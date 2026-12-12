import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ControlPlaneError,
  SandboxApiError,
  SandboxNotRunningError,
  SandboxTransportError,
} from "../src/index.js";
import { HttpControlPlaneClient, Sandbox } from "../src/internal/index.js";
import type { PauseResumeWait, SandboxAttachOptions } from "../src/internal/index.js";
import type { OutputChunk } from "../src/index.js";
import { FakeAgent } from "./fake-agent.js";
import { FakeControlPlane } from "./fake-control-plane.js";
import { requestUrl } from "./request-url.js";

let agent: FakeAgent;
let cp: FakeControlPlane;
let controlPlane: HttpControlPlaneClient;

beforeAll(async () => {
  agent = await new FakeAgent().start();
  cp = await new FakeControlPlane().start();
  cp.onMint = (token) => agent.validTokens.add(token);
  controlPlane = new HttpControlPlaneClient({ apiKey: cp.apiKey, baseUrl: cp.url });
});
afterAll(async () => {
  await agent.stop();
  await cp.stop();
});
beforeEach(() => {
  cp.records.clear();
  cp.requests.length = 0;
  cp.mintedTokens.length = 0;
  agent.requests.length = 0;
  agent.faults.length = 0;
  agent.expiredTokens.clear();
});

const options: SandboxAttachOptions = {
  agentBaseUrl: () => agent.url,
  readyTimeoutMs: 5_000,
  retry: { baseDelayMs: 1, maxDelayMs: 5 },
};

const agentPaths = () => agent.requests.map((r) => r.path);
const cpCalls = () => cp.requests.map((r) => `${r.method} ${r.path}`);
const isExecStart = (r: { method: string; path: string }) =>
  r.method === "PUT" && r.path.startsWith("/v1/processes/exec-");

describe("terminal control-plane failures", () => {
  const failure = {
    source: "placement",
    code: "capacity_exhausted",
    message: "No node could place the sandbox",
    attempts: 3,
    distinct_nodes: 2,
    occurred_at: "2026-10-26T00:00:00Z",
  };
  const failedResponse = (id: string, lastError: string | null) =>
    Response.json(
      {
        status: "failed",
        error: {
          code: "invalid_state",
          message: failure.message,
          status: "failed",
          details: { sandbox_id: id, last_error: lastError },
        },
      },
      { status: 409 },
    );

  it.each([JSON.stringify(failure), "original plain failure", null])(
    "turns HTTP create failure into a typed error without deleting: %s",
    async (lastError) => {
      const calls: string[] = [];
      const http = new HttpControlPlaneClient({
        apiKey: cp.apiKey,
        baseUrl: cp.url,
        fetch: async (input, init) => {
          calls.push(`${init?.method} ${requestUrl(input)}`);
          return failedResponse("sbx-failed", lastError);
        },
      });
      const create = vi.spyOn(http, "create");
      const error = await Sandbox.create(
        http,
        { image: "ubuntu-24.04", workload: "test" },
        options,
      ).catch((error: unknown) => error);
      const original = await create.mock.results[0]?.value.catch((error: unknown) => error);
      expect(error).toBeInstanceOf(SandboxNotRunningError);
      expect(error).not.toBeInstanceOf(ControlPlaneError);
      expect(error).toMatchObject({ id: "sbx-failed", state: "failed" });
      if (!(error instanceof SandboxNotRunningError)) throw error;
      expect(error.cause).toBe(original);
      expect(error.cause).toBeInstanceOf(ControlPlaneError);
      expect(error.cause).toMatchObject({ status: 409, code: "invalid_state" });
      expect(error.lastError).toEqual(
        lastError === JSON.stringify(failure)
          ? {
              source: failure.source,
              code: failure.code,
              message: failure.message,
              attempts: 3,
              distinctNodes: 2,
              occurredAt: new Date(failure.occurred_at),
            }
          : (lastError ?? failure.message),
      );
      expect(error.message).toContain(
        typeof error.lastError === "string" ? error.lastError : failure.message,
      );
      expect(calls).toEqual([`POST ${cp.url}/api/v1/sandboxes`]);
    },
  );

  it("preserves a failed sandbox returned by a successful create response", async () => {
    const calls: string[] = [];
    const http = new HttpControlPlaneClient({
      apiKey: cp.apiKey,
      baseUrl: cp.url,
      fetch: async (input, init) => {
        calls.push(`${init?.method} ${requestUrl(input)}`);
        return Response.json(
          { id: "sbx-failed", status: "failed", last_error: JSON.stringify(failure) },
          { status: 201 },
        );
      },
    });

    await expect(
      Sandbox.create(http, { image: "ubuntu-24.04", workload: "test" }, options),
    ).rejects.toMatchObject({
      id: "sbx-failed",
      state: "failed",
      code: failure.code,
      lastError: { message: failure.message },
    });
    expect(calls).toEqual([`POST ${cp.url}/api/v1/sandboxes`]);
  });

  it("updates the handle when HTTP resume returns the saved failure", async () => {
    const record = cp.seed("paused");
    const http = new HttpControlPlaneClient({
      apiKey: cp.apiKey,
      baseUrl: cp.url,
      fetch: async (input, init) =>
        requestUrl(input).endsWith("/resume")
          ? failedResponse(record.id, JSON.stringify(failure))
          : fetch(input, init),
    });
    const sandbox = await Sandbox.connect(http, record.id, options);
    const error = await sandbox.resume().catch((error: unknown) => error);
    expect(error).toBeInstanceOf(SandboxNotRunningError);
    expect(error).toMatchObject({ id: record.id, state: "failed", code: failure.code });
    if (!(error instanceof SandboxNotRunningError)) throw error;
    expect(error.cause).toBeInstanceOf(ControlPlaneError);
    expect(sandbox.state).toBe("failed");
    expect(sandbox.lastError).toEqual(error.lastError);
    expect(cpCalls().some((call) => call.startsWith("DELETE"))).toBe(false);
  });

  it.each([
    "failed",
    "detailed",
    "wrong-id",
    "unauthorized",
    "starting",
    "deleted",
    "deleting",
    "wrong-status",
    "transport",
    "refresh-fails",
  ])("rechecks only structured failed mint errors: %s", async (scenario) => {
    const record = cp.seed();
    let gets = 0;
    const http = new HttpControlPlaneClient({
      apiKey: cp.apiKey,
      baseUrl: cp.url,
      fetch: async (input, init) => {
        if (requestUrl(input).endsWith("/tokens")) {
          record.status = "failed";
          if (scenario === "transport") throw new Error("connection reset");
          if (scenario === "detailed" || scenario === "wrong-id") {
            return failedResponse(
              scenario === "wrong-id" ? "sbx-other" : record.id,
              JSON.stringify(failure),
            );
          }
          return Response.json(
            {
              error: {
                code: scenario === "unauthorized" ? "unauthorized" : "invalid_state",
                message: "original token error",
                status: ["starting", "deleted", "deleting"].includes(scenario)
                  ? scenario
                  : "failed",
              },
            },
            { status: scenario === "unauthorized" ? 401 : scenario === "wrong-status" ? 500 : 409 },
          );
        }
        gets++;
        if (gets > 1) {
          if (scenario === "refresh-fails") throw new Error("refresh unavailable");
          return Response.json({ ...record, last_error: JSON.stringify(failure) });
        }
        return fetch(input, init);
      },
    });
    const mint = vi.spyOn(http, "mintToken");
    const error = await Sandbox.connect(http, record.id, options).catch((error: unknown) => error);
    const result = mint.mock.results[0];
    const original = await result?.value.catch((error: unknown) => error);
    if (scenario === "failed" || scenario === "detailed") {
      expect(error).toBeInstanceOf(SandboxNotRunningError);
      expect(error).toMatchObject({
        id: record.id,
        state: "failed",
        code: failure.code,
        lastError: { message: failure.message },
      });
      if (!(error instanceof SandboxNotRunningError)) throw error;
      expect(error.cause).toBe(original);
    } else {
      expect(error).toBe(original);
    }
    expect(gets).toBe(scenario === "failed" || scenario === "refresh-fails" ? 2 : 1);
  });
});

describe("Sandbox.create / connect", () => {
  it("creates, uses the token from the create response, waits for health and runs commands", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );

    expect(sandbox.state).toBe("running");
    expect(cpCalls()).toEqual(["POST /api/v1/sandboxes"]);
    expect(agentPaths()).toEqual(["/v1/health"]);

    const result = await sandbox.exec({ shell: "echo hello" });
    expect(result.stdout).toBe("hello\n");
    expect(agent.requests.at(-1)?.authorization).toBe("Bearer tok-1");
    expect(cpCalls()).toEqual(["POST /api/v1/sandboxes"]);
    expect(cp.mintedTokens).toEqual(["tok-1"]);
  });

  const retentionIgnoringControlPlane = () =>
    new HttpControlPlaneClient({
      apiKey: cp.apiKey,
      baseUrl: cp.url,
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        if (init?.method !== "POST" || !requestUrl(input).endsWith("/api/v1/sandboxes"))
          return response;
        const body = await response.json();
        delete body.idle_delete_timeout_seconds;
        const replayed = response.headers.get("Idempotent-Replayed");
        const headers = replayed === null ? undefined : { "Idempotent-Replayed": replayed };
        return Response.json(body, { status: response.status, headers });
      },
    });

  it("refuses an idle retention policy ignored by an older control plane and cleans up the allocation", async () => {
    await expect(
      Sandbox.create(
        retentionIgnoringControlPlane(),
        { image: "ubuntu-24.04", workload: "test", idleDeleteTimeoutSeconds: 604800 },
        options,
      ),
    ).rejects.toThrow("control plane did not accept idle deletion policy");
    const allocated = [...cp.records.values()][0];
    expect(allocated?.status).toBe("deleting");
    expect(agentPaths()).toEqual([]);
  });

  it("cleans up a fresh keyed allocation when idle retention is ignored", async () => {
    await expect(
      Sandbox.create(
        retentionIgnoringControlPlane(),
        {
          image: "ubuntu-24.04",
          workload: "test",
          idleDeleteTimeoutSeconds: 604800,
          idempotencyKey: "key-1",
        },
        options,
      ),
    ).rejects.toThrow("control plane did not accept idle deletion policy");
    expect([...cp.records.values()][0]?.status).toBe("deleting");
  });

  it("keeps a replayed keyed sandbox when idle retention is ignored", async () => {
    const existing = cp.seed("running");
    existing.idempotency_key = "key-1";
    await expect(
      Sandbox.create(
        retentionIgnoringControlPlane(),
        {
          image: "ubuntu-24.04",
          workload: "test",
          idleDeleteTimeoutSeconds: 604800,
          idempotencyKey: "key-1",
        },
        options,
      ),
    ).rejects.toThrow("control plane did not accept idle deletion policy");
    expect(cp.records.get(existing.id)?.status).toBe("running");
    expect(cpCalls().filter((c) => c.startsWith("DELETE"))).toEqual([]);
  });

  it("accepts an acknowledged idle retention policy and runs commands", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test", idleDeleteTimeoutSeconds: 604800 },
      options,
    );
    expect((await sandbox.exec({ shell: "echo hello" })).stdout).toBe("hello\n");
  });

  it("mints a token when the create response has none", async () => {
    cp.tokenOnCreate = false;
    try {
      const sandbox = await Sandbox.create(
        controlPlane,
        { image: "ubuntu-24.04", workload: "test" },
        options,
      );
      expect(cpCalls()).toEqual([
        "POST /api/v1/sandboxes",
        `POST /api/v1/sandboxes/${sandbox.id}/tokens`,
      ]);
      expect((await sandbox.exec({ shell: "echo hello" })).stdout).toBe("hello\n");
      expect(agent.requests.at(-1)?.authorization).toBe("Bearer tok-1");
      expect(cp.mintedTokens).toEqual(["tok-1"]);
    } finally {
      cp.tokenOnCreate = true;
    }
  });

  it("connects to an existing sandbox by id, minting a token", async () => {
    const record = cp.seed();
    const sandbox = await Sandbox.connect(controlPlane, record.id, options);
    expect(sandbox.id).toBe(record.id);
    expect(cpCalls()).toEqual([
      `GET /api/v1/sandboxes/${record.id}`,
      `POST /api/v1/sandboxes/${record.id}/tokens`,
    ]);
    expect((await sandbox.listProcesses()).length).toBe(0);
    expect(agent.requests.at(-1)?.authorization).toBe("Bearer tok-1");
  });

  it("keeps polling health through connection resets and 503 unavailable", async () => {
    const record = cp.seed("starting");
    agent.faults.push("reset", "reset", "reset", "unavailable");
    const sandbox = await Sandbox.connect(controlPlane, record.id, options);
    expect(sandbox.state).toBe("starting");
    expect(agentPaths().filter((p) => p === "/v1/health").length).toBe(5);
    expect(cpCalls().filter((c) => c === `GET /api/v1/sandboxes/${record.id}`).length).toBe(3);
  });

  it("gives up early when the control plane reports a terminal state", async () => {
    const record = cp.seed("starting");
    agent.faults.push(...Array<"reset">(6).fill("reset"));
    const flipAfterMint = new HttpControlPlaneClient({
      apiKey: cp.apiKey,
      baseUrl: cp.url,
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        if (requestUrl(input).endsWith("/tokens")) record.status = "failed";
        return response;
      },
    });
    const err = await Sandbox.connect(flipAfterMint, record.id, options).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxNotRunningError);
    expect(err).toMatchObject({ id: record.id, state: "failed" });
    expect((err as SandboxNotRunningError).cause).toBeInstanceOf(SandboxTransportError);
    expect(agentPaths()).toEqual(["/v1/health", "/v1/health", "/v1/health"]);
  });

  it("surfaces the assigner failure after health DNS failure without waiting for the deadline", async () => {
    const record = cp.seed("starting");
    const failure = {
      source: "assigner",
      code: "placement_attempts_exhausted",
      message: "placement failed after 3 attempts on 2 nodes",
      attempts: 3,
      distinct_nodes: 2,
      occurred_at: "2026-10-23T10:00:00Z",
    };
    const dnsError = Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
    const failing = new HttpControlPlaneClient({
      apiKey: cp.apiKey,
      baseUrl: cp.url,
      fetch: async (input, init) => {
        if (record.status === "failed") {
          return Response.json({ ...record, last_error: JSON.stringify(failure) });
        }
        return fetch(input, init);
      },
    });
    const started = Date.now();
    const error = await Sandbox.connect(failing, record.id, {
      ...options,
      readyTimeoutMs: 60_000,
      retry: { maxAttempts: 1 },
      fetch: async () => {
        record.status = "failed";
        throw dnsError;
      },
    }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(SandboxNotRunningError);
    expect(error).toMatchObject({
      state: "failed",
      code: "placement_attempts_exhausted",
      message: expect.stringContaining(failure.message),
      lastError: { message: failure.message, attempts: 3, distinctNodes: 2 },
      cause: expect.any(SandboxTransportError),
    });
    if (!(error instanceof SandboxNotRunningError)) throw error;
    expect(error.cause).toMatchObject({ cause: dnsError });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("exposes the refreshed failure on an existing sandbox handle", async () => {
    const record = cp.seed("running");
    const failure = {
      source: "assigner",
      code: "boot_failed",
      message: "VM boot failed",
      attempts: 1,
      distinct_nodes: 1,
      occurred_at: "2026-10-23T10:00:00Z",
    };
    const refreshing = new HttpControlPlaneClient({
      apiKey: cp.apiKey,
      baseUrl: cp.url,
      fetch: async (input, init) =>
        record.status === "failed"
          ? Response.json({ ...record, last_error: JSON.stringify(failure) })
          : fetch(input, init),
    });
    const sandbox = await Sandbox.connect(refreshing, record.id, options);
    expect(sandbox.lastError).toBeUndefined();
    record.status = "failed";
    await sandbox.refresh();
    expect(sandbox.lastError).toMatchObject({ code: "boot_failed", message: "VM boot failed" });
  });

  it("retains a string failure reason when refusing an already failed sandbox", async () => {
    const failed = new HttpControlPlaneClient({
      apiKey: "k",
      fetch: async () =>
        Response.json({
          id: "sbx-failed",
          status: "failed",
          last_error: "agent boot failed: disk unavailable",
        }),
    });
    await expect(Sandbox.connect(failed, "sbx-failed", options)).rejects.toMatchObject({
      state: "failed",
      lastError: "agent boot failed: disk unavailable",
      message: expect.stringContaining("agent boot failed: disk unavailable"),
    });
  });

  it("refuses to attach to a deleting sandbox without minting or polling health", async () => {
    const record = cp.seed("deleting");
    const err = await Sandbox.connect(controlPlane, record.id, options).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxNotRunningError);
    expect(err).toMatchObject({ id: record.id, state: "deleting" });
    expect(cpCalls()).toEqual([`GET /api/v1/sandboxes/${record.id}`]);
    expect(agentPaths()).toEqual([]);
  });

  it("deletes the sandbox when attaching after create fails", async () => {
    agent.faults.push(...Array<"reset">(30).fill("reset"));
    const err = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      { ...options, readyTimeoutMs: 300 },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxTransportError);
    const id = [...cp.records.keys()][0]!;
    expect(cp.records.get(id)?.status).toBe("deleting");
    expect(cpCalls().at(-1)).toBe(`DELETE /api/v1/sandboxes/${id}`);
  });

  it("keeps a keyed sandbox when attaching after create fails", async () => {
    const existing = cp.seed("running");
    existing.idempotency_key = "key-1";
    agent.faults.push(...Array<"reset">(30).fill("reset"));
    const err = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test", idempotencyKey: "key-1" },
      { ...options, readyTimeoutMs: 300 },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxTransportError);
    expect(cp.records.get(existing.id)?.status).toBe("running");
    expect(cpCalls().filter((c) => c.startsWith("DELETE"))).toEqual([]);
  });

  it("times out waiting for health", async () => {
    const record = cp.seed("starting");
    agent.faults.push(...Array<"reset">(30).fill("reset"));
    const err = await Sandbox.connect(controlPlane, record.id, {
      ...options,
      readyTimeoutMs: 300,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxTransportError);
    expect((err as Error).message).toContain("not reachable within 300ms");
  });

  it("connects to a pausing sandbox without waiting for the agent", async () => {
    const record = cp.seed("pausing");
    const sandbox = await Sandbox.connect(controlPlane, record.id, options);
    expect(sandbox.state).toBe("pausing");
    expect(agentPaths()).toEqual([]);
  });

  it("connects to a paused sandbox without waiting for the agent", async () => {
    const record = cp.seed("paused");
    const sandbox = await Sandbox.connect(controlPlane, record.id, options);
    expect(sandbox.state).toBe("paused");
    expect(agentPaths()).toEqual([]);

    expect((await sandbox.resume()).state).toBe("running");
    expect((await sandbox.exec({ shell: "echo back" })).stdout).toBe("back\n");
  });

  it("refuses to mint for a deleted sandbox", async () => {
    const record = cp.seed("deleted");
    const err = await Sandbox.connect(controlPlane, record.id, options).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxNotRunningError);
    expect(err).toMatchObject({ id: record.id, state: "deleted" });
    expect(cpCalls()).toEqual([`GET /api/v1/sandboxes/${record.id}`]);
  });
});

describe("token lifecycle through the control plane", () => {
  it("re-mints via cp.mintToken after token_expired", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    agent.expiredTokens.add("tok-1");

    const result = await sandbox.exec({ shell: "echo again" });
    expect(result.stdout).toBe("again\n");
    const execAuth = agent.requests.filter(isExecStart).map((r) => r.authorization);
    expect(execAuth).toEqual(["Bearer tok-1", "Bearer tok-2"]);
    expect(cpCalls()).toEqual([
      "POST /api/v1/sandboxes",
      `POST /api/v1/sandboxes/${sandbox.id}/tokens`,
    ]);
    expect(cp.mintedTokens).toEqual(["tok-1", "tok-2"]);
  });
});

describe("tokens shared across handles", () => {
  const execAuth = () => agent.requests.filter(isExecStart).map((r) => r.authorization);

  it("reuses one token for every connect to a sandbox", async () => {
    const record = cp.seed();
    const handles = await Promise.all(
      Array.from({ length: 5 }, () => Sandbox.connect(controlPlane, record.id, options)),
    );
    const later = await Sandbox.connect(controlPlane, record.id, options);
    for (const sandbox of [...handles, later]) await sandbox.exec({ shell: "true" });

    expect(cp.mintedTokens).toEqual(["tok-1"]);
    expect(execAuth()).toEqual(Array<string>(6).fill("Bearer tok-1"));
  });

  it("reuses the token a create returned", async () => {
    const created = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    const connected = await Sandbox.connect(controlPlane, created.id, options);
    await connected.exec({ shell: "true" });

    expect(cpCalls()).toEqual(["POST /api/v1/sandboxes", `GET /api/v1/sandboxes/${created.id}`]);
    expect(execAuth()).toEqual(["Bearer tok-1"]);
  });

  it("mints again once a token is past the point it would be refreshed", async () => {
    cp.tokenTtlMs = 0;
    try {
      const record = cp.seed();
      await Sandbox.connect(controlPlane, record.id, options);
      await Sandbox.connect(controlPlane, record.id, options);
      expect(cp.mintedTokens).toEqual(["tok-1", "tok-2", "tok-3", "tok-4"]);
    } finally {
      cp.tokenTtlMs = 3_600_000;
    }
  });

  it("hands later connects the token minted after the agent rejected the shared one", async () => {
    const record = cp.seed();
    const first = await Sandbox.connect(controlPlane, record.id, options);
    agent.expiredTokens.add("tok-1");
    await first.exec({ shell: "true" });
    const second = await Sandbox.connect(controlPlane, record.id, options);
    await second.exec({ shell: "true" });

    expect(cp.mintedTokens).toEqual(["tok-1", "tok-2"]);
    expect(execAuth()).toEqual(["Bearer tok-1", "Bearer tok-2", "Bearer tok-2"]);
  });

  it("refreshes a handle with the token another handle already re-minted", async () => {
    const record = cp.seed();
    const first = await Sandbox.connect(controlPlane, record.id, options);
    const second = await Sandbox.connect(controlPlane, record.id, options);
    await first.exec({ shell: "true" });
    await second.exec({ shell: "true" });
    agent.expiredTokens.add("tok-1");
    await first.exec({ shell: "true" });
    await second.exec({ shell: "true" });

    expect(cp.mintedTokens).toEqual(["tok-1", "tok-2"]);
    expect(execAuth()).toEqual([
      "Bearer tok-1",
      "Bearer tok-1",
      "Bearer tok-1",
      "Bearer tok-2",
      "Bearer tok-1",
      "Bearer tok-2",
    ]);
  });

  it("does not send the token seen at attach once it is past its refresh point", async () => {
    cp.tokenTtlMs = 0;
    try {
      const record = cp.seed();
      const sandbox = await Sandbox.connect(controlPlane, record.id, options);
      await sandbox.exec({ shell: "true" });
      expect(execAuth()).toEqual(["Bearer tok-3"]);
    } finally {
      cp.tokenTtlMs = 3_600_000;
    }
  });

  it("keeps a handle's fresh token after the shared cache evicts its sandbox", async () => {
    const record = cp.seed();
    const sandbox = await Sandbox.connect(controlPlane, record.id, options);
    const others = Array.from({ length: 1_000 }, () => cp.seed());
    for (let i = 0; i < others.length; i += 100) {
      await Promise.all(
        others.slice(i, i + 100).map((other) => Sandbox.connect(controlPlane, other.id, options)),
      );
    }
    await sandbox.exec({ shell: "true" });

    expect(cp.mintedTokens).toHaveLength(1_001);
    expect(execAuth()).toEqual(["Bearer tok-1"]);
  });

  it("stops minting for a rate-limited sandbox until Retry-After passes", async () => {
    const record = cp.seed();
    let mints = 0;
    const limited = new HttpControlPlaneClient({
      apiKey: cp.apiKey,
      baseUrl: cp.url,
      fetch: async (input, init) => {
        if (!requestUrl(input).endsWith("/tokens")) return fetch(input, init);
        mints++;
        return Response.json(
          { message: "Too Many Attempts." },
          { status: 429, headers: { "Retry-After": "30" } },
        );
      },
    });

    const errors = await Promise.all(
      Array.from({ length: 3 }, () =>
        Sandbox.connect(limited, record.id, options).catch((e: unknown) => e),
      ),
    );
    const again = await Sandbox.connect(limited, record.id, options).catch((e: unknown) => e);

    expect(mints).toBe(1);
    for (const error of [...errors, again]) {
      expect(error).toMatchObject({ status: 429, retryAfterMs: 30_000 });
    }
  });
});

describe("lifecycle", () => {
  describe("pause and resume wait for the sandbox to settle", () => {
    const create = () =>
      Sandbox.create(controlPlane, { image: "ubuntu-24.04", workload: "test" }, options);
    beforeEach(() => {
      cp.settleMs = 300;
      return () => {
        cp.settleMs = 0;
      };
    });

    it("pause resolves with the paused record", async () => {
      const sandbox = await create();
      expect((await sandbox.pause()).state).toBe("paused");
      expect(sandbox.state).toBe("paused");
    });

    it("resume resolves once the sandbox is running and the agent answers", async () => {
      const sandbox = await create();
      await sandbox.pause();
      agent.requests.length = 0;
      agent.faults.push("unavailable");
      expect((await sandbox.resume()).state).toBe("running");
      expect(agentPaths().filter((path) => path === "/v1/health")).toHaveLength(2);
    });

    it("pause fails when the sandbox is not paused within timeoutMs", async () => {
      const sandbox = await create();
      const error = await sandbox.pause(50).catch((e: unknown) => e);
      expect(String(error)).toContain("is pausing, not paused: not settled within 50ms");
      expect(sandbox.state).toBe("pausing");
    });

    it("resume fails with SandboxNotRunningError when not running within timeoutMs", async () => {
      const sandbox = await create();
      await sandbox.pause();
      const error = await sandbox.resume(50).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SandboxNotRunningError);
      expect(error).toMatchObject({ id: sandbox.id, state: "resuming" });
    });

    it("resume does not wait for a state read that stalls after the agent fails its health check", async () => {
      const sandbox = await create();
      await sandbox.pause();
      agent.faults.push(...Array<"unavailable">(40).fill("unavailable"));
      const get = controlPlane.get.bind(controlPlane);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let reads = 0;
      const spy = vi.spyOn(controlPlane, "get").mockImplementation(async (id) => {
        const result = await get(id);
        if (++reads === 3) await held;
        return result;
      });
      try {
        const started = Date.now();
        const error = await sandbox.resume(1_000).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(SandboxTransportError);
        expect(String(error)).toContain("not reachable within 1000ms");
        expect(Date.now() - started).toBeLessThan(1_500);
      } finally {
        release();
        spy.mockRestore();
      }
    });

    it("resume keeps one cut-off when running is first read after timeoutMs", async () => {
      const sandbox = await create();
      await sandbox.pause();
      agent.faults.push(...Array<"unavailable">(40).fill("unavailable"));
      const get = controlPlane.get.bind(controlPlane);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const started = Date.now();
      let settled = false;
      // The state is decided here, after the request, so the fake's own settle timer cannot flip
      // it and a read that starts a moment before the cut-off sees `resuming` while time is left to
      // poll again. `running` lands at a fixed 700ms, inside the 250ms the SDK allows past its
      // 500ms cut-off however late the read started.
      const spy = vi.spyOn(controlPlane, "get").mockImplementation(async (id) => {
        if (settled) await held;
        const record = await get(id);
        if (Date.now() - started < 500) return { ...record, state: "resuming" };
        await new Promise((resolve) => setTimeout(resolve, started + 700 - Date.now()));
        settled = true;
        return { ...record, state: "running" };
      });
      try {
        const error = await sandbox.resume(500).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(SandboxTransportError);
        expect(Date.now() - started).toBeLessThan(900);
      } finally {
        release();
        spy.mockRestore();
      }
    });

    it("fails at once when the sandbox leaves the transition for another state", async () => {
      const sandbox = await create();
      const pausing = sandbox.pause().catch((e: unknown) => e);
      setTimeout(() => (cp.records.get(sandbox.id)!.status = "failed"), 50);
      expect(String(await pausing)).toContain("is failed, not paused: it left the transition");
    });

    it("requestPause and requestResume resolve on acceptance", async () => {
      const sandbox = await create();
      expect((await sandbox.requestPause()).state).toBe("pausing");
      await vi.waitFor(async () => expect((await sandbox.refresh()).state).toBe("paused"));
      expect((await sandbox.requestResume()).state).toBe("resuming");
    });
  });

  it("pause, resume and delete update state", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    expect((await sandbox.pause()).state).toBe("paused");
    expect(sandbox.state).toBe("paused");
    expect((await sandbox.resume()).state).toBe("running");
    expect((await sandbox.delete()).state).toBe("deleting");
    expect(sandbox.state).toBe("deleting");
  });
});

describe("ports", () => {
  it("exposes, lists and unexposes ports through the agent, re-checking and replaying once", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    agent.requests.length = 0;
    cp.requests.length = 0;
    agent.faults.push("reset", "reset", "reset");

    const exposure = await sandbox.exposePort(8080);
    expect(exposure.hostname).toMatch(
      new RegExp(`^port-8080-[a-z]{8}-${agent.sandboxId}\\.${agent.sandboxDomain}$`),
    );
    expect(agentPaths().filter((p) => p === "/v1/ports/8080")).toHaveLength(4);
    expect(cpCalls()).toEqual([`GET /api/v1/sandboxes/${sandbox.id}`]);

    expect(await sandbox.listPorts()).toEqual([exposure]);
    await sandbox.unexposePort(8080);
    expect(await sandbox.listPorts()).toEqual([]);
  });
});

describe("disks", () => {
  it("attaches and lists sticky disks, re-checking but not replaying an attach", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    agent.restartVm();
    agent.entityJwts.set(9, "entity-jwt-9");
    agent.requests.length = 0;
    cp.requests.length = 0;
    const input = {
      entityId: 9,
      entityJwt: "entity-jwt-9",
      mountPath: "/home/blacksmith/.gradle",
    };

    agent.faults.push("reset");
    await expect(sandbox.attachDisk(input)).rejects.toBeInstanceOf(SandboxTransportError);
    expect(agentPaths().filter((p) => p === "/v1/disks")).toHaveLength(1);
    expect(cpCalls()).toEqual([`GET /api/v1/sandboxes/${sandbox.id}`]);

    const disk = await sandbox.attachDisk(input);
    expect(disk).toMatchObject({ entityId: 9, mountPath: "/home/blacksmith/.gradle" });

    expect(await sandbox.listDisks()).toEqual([disk]);
  });
});

describe("transport-error re-check", () => {
  it("retries once when the control plane still says running", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    cp.requests.length = 0;
    agent.faults.push("reset", "reset", "reset");

    expect(await sandbox.listProcesses()).toEqual([]);
    expect(agentPaths().filter((p) => p === "/v1/processes").length).toBe(4);
    expect(cpCalls()).toEqual([`GET /api/v1/sandboxes/${sandbox.id}`]);
  });

  it("rechecks a gone response after replaying a transport failure", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    cp.requests.length = 0;
    agent.faults.push("reset", "reset", "reset", "sandbox_failed", "sandbox_failed");

    expect(await sandbox.listProcesses()).toEqual([]);
    expect(agentPaths().filter((p) => p === "/v1/processes")).toHaveLength(6);
    expect(cpCalls()).toHaveLength(3);
  });

  it("rechecks a gone response after transport replay when the sandbox has failed", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    cp.requests.length = 0;
    agent.faults.push("reset", "reset", "reset", "sandbox_failed");
    const get = controlPlane.get.bind(controlPlane);
    let reads = 0;
    const spy = vi.spyOn(controlPlane, "get").mockImplementation(async (id) => {
      if (++reads === 2) cp.records.get(id)!.status = "failed";
      return get(id);
    });
    try {
      await expect(sandbox.listProcesses()).rejects.toMatchObject({
        id: sandbox.id,
        state: "failed",
      });
      expect(cpCalls()).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });

  it("does not replay a second transport failure after recovering a gone response", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    cp.requests.length = 0;
    agent.faults.push(
      "reset",
      "reset",
      "reset",
      "sandbox_failed",
      "sandbox_failed",
      "reset",
      "reset",
      "reset",
    );

    await expect(sandbox.listProcesses()).rejects.toBeInstanceOf(SandboxTransportError);
    expect(agentPaths().filter((p) => p === "/v1/processes")).toHaveLength(8);
    expect(cpCalls()).toHaveLength(3);
  });

  it("replays exec under the same process id once the control plane says running", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    cp.requests.length = 0;
    agent.faults.push("reset", "reset", "reset");

    const result = await sandbox.exec({ shell: "echo once" });
    expect(result.stdout).toBe("once\n");
    const starts = agent.requests.filter(isExecStart).map((r) => r.path);
    expect(starts).toHaveLength(4);
    expect(new Set(starts).size).toBe(1);
    expect(cpCalls()).toEqual([`GET /api/v1/sandboxes/${sandbox.id}`]);
  });

  it("starts a process once under a generated id however often the start is retried", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    agent.faults.push("reset", "reset", "reset");

    const process = await sandbox.startProcess({ shell: "sleep 30" });
    expect(process.id).toMatch(/^proc-[0-9a-f-]{36}$/);
    const starts = agent.requests.filter((r) => r.method === "PUT").map((r) => r.path);
    expect(starts).toHaveLength(4);
    expect(new Set(starts)).toEqual(new Set([`/v1/processes/${process.id}`]));
    expect((await sandbox.listProcesses()).map((p) => p.id)).toEqual([process.id]);
    await sandbox.killProcess(process.id);
  });

  it("starts a second process for a second startProcess call with the same spec", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    const first = await sandbox.startProcess({ shell: "sleep 30" });
    const second = await sandbox.startProcess({ shell: "sleep 30" });
    expect(second.id).not.toBe(first.id);
    expect(await sandbox.listProcesses()).toHaveLength(2);
    await Promise.all([first, second].map((p) => sandbox.killProcess(p.id)));
  });

  it("returns the existing process when startProcess is replayed under a fixed id", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    const first = await sandbox.startProcess({ shell: "sleep 30" }, { processId: "build" });
    const second = await sandbox.startProcess({ shell: "sleep 30" }, { processId: "build" });
    expect(second).toEqual(first);
    expect(await sandbox.listProcesses()).toHaveLength(1);
    await sandbox.killProcess("build");
  });

  it("replays exec after the output stream kept dropping without running the command twice", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    cp.requests.length = 0;
    const marker = join(agent.fsRoot, "sandbox-ran-once");
    agent.faults.push("pass", "cut-stream", "cut-stream", "cut-stream");

    const result = await sandbox.exec({
      shell: `echo run >> ${marker}; for i in $(seq 10); do echo tick; sleep 0.1; done; cat ${marker}`,
    });
    expect(result.stdout).toBe(`${"tick\n".repeat(10)}run\n`);
    expect(await readFile(marker, "utf8")).toBe("run\n");
    expect(agent.requests.filter(isExecStart)).toHaveLength(2);
    expect(cpCalls()).toEqual([`GET /api/v1/sandboxes/${sandbox.id}`]);
  });

  it("does not replay an exec that ran out of its own deadline", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    cp.requests.length = 0;

    const err = await sandbox
      .exec({ shell: "sleep 5" }, { timeoutMs: 100 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxTransportError);
    expect(err).toMatchObject({ method: "EXEC" });
    expect(agent.requests.filter(isExecStart)).toHaveLength(1);
    expect(await sandbox.listProcesses()).toEqual([]);
  });

  it("surfaces SandboxNotRunningError when a resume outlives the cycle timeout", async () => {
    const waits: PauseResumeWait[] = [];
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      { ...options, pauseResumeTimeoutMs: 400, onPauseResumeWait: (wait) => waits.push(wait) },
    );
    cp.records.get(sandbox.id)!.status = "resuming";
    agent.faults.push("reset", "reset", "reset");

    const started = Date.now();
    const err = await sandbox.exec({ shell: "echo nope" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxNotRunningError);
    expect(err).toMatchObject({ id: sandbox.id, state: "resuming" });
    expect(String((err as SandboxNotRunningError).cause)).toContain("within 400ms");
    expect(agent.requests.filter(isExecStart)).toHaveLength(3);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({
      id: sandbox.id,
      from: "resuming",
      state: "resuming",
      outcome: "timeout",
    });
  });

  it("fails at once when an idle pause settles with no resume instead of waiting out the cycle timeout", async () => {
    const waits: PauseResumeWait[] = [];
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      { ...options, pauseResumeTimeoutMs: 30_000, onPauseResumeWait: (wait) => waits.push(wait) },
    );
    const record = cp.records.get(sandbox.id)!;
    record.status = "pausing";
    agent.faults.push("reset", "reset", "reset");
    setTimeout(() => (record.status = "paused"), 100);

    const started = Date.now();
    const err = await sandbox.exec({ shell: "echo nope" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxNotRunningError);
    expect(err).toMatchObject({ id: sandbox.id, state: "paused" });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(agent.requests.filter(isExecStart)).toHaveLength(3);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ from: "pausing", state: "paused", outcome: "not_running" });
  });

  it("does not wait at all for a sandbox already paused", async () => {
    const waits: PauseResumeWait[] = [];
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      { ...options, onPauseResumeWait: (wait) => waits.push(wait) },
    );
    cp.requests.length = 0;
    cp.records.get(sandbox.id)!.status = "paused";
    agent.faults.push("sandbox_paused", "sandbox_paused");

    const err = await sandbox.listProcesses().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxNotRunningError);
    expect(err).toMatchObject({ state: "paused" });
    expect(cpCalls().filter((c) => c === `GET /api/v1/sandboxes/${sandbox.id}`)).toHaveLength(1);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ from: "paused", state: "paused", outcome: "not_running" });
  });

  it("waits through a pause → resume cycle and replays once the sandbox runs again", async () => {
    const waits: PauseResumeWait[] = [];
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      { ...options, onPauseResumeWait: (wait) => waits.push(wait) },
    );
    cp.requests.length = 0;
    const record = cp.records.get(sandbox.id)!;
    record.status = "pausing";
    // The retired socket answers for the old VM; another caller resumes the moment the pause
    // settles, so the polls see pausing → resuming → running.
    agent.faults.push("sandbox_paused", "sandbox_paused");
    setTimeout(() => (record.status = "resuming"), 300);
    setTimeout(() => (record.status = "running"), 900);

    expect(await sandbox.listProcesses()).toEqual([]);
    expect(sandbox.state).toBe("running");
    expect(
      cpCalls().filter((c) => c === `GET /api/v1/sandboxes/${sandbox.id}`).length,
    ).toBeGreaterThanOrEqual(3);
    expect(agentPaths().at(-1)).toBe("/v1/processes");
    expect(agentPaths()).toContain("/v1/health");
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ from: "pausing", state: "running", outcome: "running" });
    expect(waits[0]?.waitedMs).toBeGreaterThanOrEqual(900);
  });

  it("fails as unreachable when the record runs again but the agent never answers in time", async () => {
    const waits: PauseResumeWait[] = [];
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      { ...options, pauseResumeTimeoutMs: 600, onPauseResumeWait: (wait) => waits.push(wait) },
    );
    const record = cp.records.get(sandbox.id)!;
    record.status = "resuming";
    agent.faults.push(
      "sandbox_paused",
      "sandbox_paused",
      ...Array<"unavailable">(40).fill("unavailable"),
    );
    setTimeout(() => (record.status = "running"), 100);

    const err = await sandbox.listProcesses().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxTransportError);
    expect(err).not.toBeInstanceOf(SandboxNotRunningError);
    expect(String(err)).toContain("not reachable within");
    expect(sandbox.state).toBe("running");
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ from: "resuming", state: "running", outcome: "timeout" });
  });

  it("polls once more on the deadline itself instead of giving up early", async () => {
    const waits: PauseResumeWait[] = [];
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      { ...options, pauseResumeTimeoutMs: 400, onPauseResumeWait: (wait) => waits.push(wait) },
    );
    const record = cp.records.get(sandbox.id)!;
    record.status = "resuming";
    agent.faults.push("sandbox_paused", "sandbox_paused");
    // 250 ms back-off, then the next 500 ms step is clipped to the 150 ms left: seen at 400 ms.
    setTimeout(() => (record.status = "running"), 320);

    expect(await sandbox.listProcesses()).toEqual([]);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ from: "resuming", state: "running", outcome: "running" });
  });

  it("bounds a slow control-plane poll and ignores its late result", async () => {
    const waits: PauseResumeWait[] = [];
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      { ...options, pauseResumeTimeoutMs: 300, onPauseResumeWait: (wait) => waits.push(wait) },
    );
    const record = cp.records.get(sandbox.id)!;
    record.status = "resuming";
    agent.faults.push("sandbox_paused", "sandbox_paused");
    const get = controlPlane.get.bind(controlPlane);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;
    const spy = vi.spyOn(controlPlane, "get").mockImplementation(async (id) => {
      const result = await get(id);
      if (++reads === 2) await held;
      return result;
    });
    try {
      const started = Date.now();
      await expect(sandbox.listProcesses()).rejects.toBeInstanceOf(SandboxNotRunningError);
      expect(Date.now() - started).toBeLessThan(1_500);
      expect(waits[0]?.outcome).toBe("timeout");
      record.status = "running";
      release();
      await new Promise((resolve) => setImmediate(resolve));
      expect(sandbox.state).toBe("resuming");
    } finally {
      release();
      spy.mockRestore();
    }
  });

  it("bounds a slow control-plane readiness read after the sandbox resumes", async () => {
    const waits: PauseResumeWait[] = [];
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      { ...options, pauseResumeTimeoutMs: 300, onPauseResumeWait: (wait) => waits.push(wait) },
    );
    cp.records.get(sandbox.id)!.status = "resuming";
    agent.faults.push(
      "sandbox_paused",
      "sandbox_paused",
      ...Array<"unavailable">(40).fill("unavailable"),
    );
    const get = controlPlane.get.bind(controlPlane);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;
    const spy = vi.spyOn(controlPlane, "get").mockImplementation(async (id) => {
      const result = await get(id);
      if (++reads === 3) await held;
      return result;
    });
    const resumed = setTimeout(() => (cp.records.get(sandbox.id)!.status = "running"), 100);
    try {
      const started = Date.now();
      const err = await sandbox.listProcesses().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SandboxTransportError);
      expect(String(err)).toContain("not reachable within 300ms");
      expect(Date.now() - started).toBeLessThan(1_500);
      expect(waits[0]).toMatchObject({ state: "running", outcome: "timeout" });
    } finally {
      clearTimeout(resumed);
      release();
      spy.mockRestore();
    }
  });

  it("bounds a stalled health check after the sandbox resumes", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      { ...options, pauseResumeTimeoutMs: 300 },
    );
    cp.records.get(sandbox.id)!.status = "resuming";
    agent.faults.push("sandbox_paused", "sandbox_paused", ...Array<"stall">(40).fill("stall"));
    const resumed = setTimeout(() => (cp.records.get(sandbox.id)!.status = "running"), 100);
    try {
      const started = Date.now();
      await expect(sandbox.listProcesses()).rejects.toBeInstanceOf(SandboxTransportError);
      expect(Date.now() - started).toBeLessThan(1_500);
    } finally {
      clearTimeout(resumed);
    }
  });

  it("aborts the initial control-plane recheck without waiting for its response", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    cp.records.get(sandbox.id)!.status = "resuming";
    agent.faults.push("sandbox_paused", "sandbox_paused");
    const get = controlPlane.get.bind(controlPlane);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;
    const spy = vi.spyOn(controlPlane, "get").mockImplementation(async (id) => {
      const record = await get(id);
      if (++reads === 1) await held;
      return record;
    });
    const controller = new AbortController();
    const reason = new Error("caller gave up");
    const aborted = setTimeout(() => controller.abort(reason), 100);
    try {
      await expect(sandbox.listProcesses({ signal: controller.signal })).rejects.toBe(reason);
    } finally {
      clearTimeout(aborted);
      release();
      spy.mockRestore();
    }
  });

  it("stops the wait when the caller's signal fires", async () => {
    const waits: PauseResumeWait[] = [];
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      { ...options, onPauseResumeWait: (wait) => waits.push(wait) },
    );
    cp.records.get(sandbox.id)!.status = "resuming";
    agent.faults.push("sandbox_paused", "sandbox_paused");
    const controller = new AbortController();
    const reason = new Error("caller gave up");
    setTimeout(() => controller.abort(reason), 100);

    const started = Date.now();
    const err = await sandbox.listProcesses({ signal: controller.signal }).catch((e: unknown) => e);
    expect(err).toBe(reason);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ from: "resuming", outcome: "aborted" });
  });

  it("stops waiting for the agent's health when the caller's signal fires", async () => {
    const waits: PauseResumeWait[] = [];
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      { ...options, pauseResumeTimeoutMs: 10_000, onPauseResumeWait: (wait) => waits.push(wait) },
    );
    const record = cp.records.get(sandbox.id)!;
    record.status = "resuming";
    // The record runs again at 50 ms; the agent on the new host never answers.
    agent.faults.push(
      "sandbox_paused",
      "sandbox_paused",
      ...Array<"unavailable">(40).fill("unavailable"),
    );
    setTimeout(() => (record.status = "running"), 50);
    const controller = new AbortController();
    const reason = new Error("caller gave up");
    setTimeout(() => controller.abort(reason), 400);

    const started = Date.now();
    const err = await sandbox.listProcesses({ signal: controller.signal }).catch((e: unknown) => e);
    expect(err).toBe(reason);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ from: "resuming", state: "running", outcome: "aborted" });
  });

  it("reports a wait the control plane cut short as failed", async () => {
    const waits: PauseResumeWait[] = [];
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      { ...options, onPauseResumeWait: (wait) => waits.push(wait) },
    );
    cp.records.get(sandbox.id)!.status = "resuming";
    agent.faults.push("sandbox_paused", "sandbox_paused");
    const outage = new SandboxApiError(503, { code: "unavailable", message: "control plane down" });
    const get = controlPlane.get.bind(controlPlane);
    let reads = 0;
    // The recheck's own read sees `resuming`; the wait's first poll meets the outage.
    const spy = vi.spyOn(controlPlane, "get").mockImplementation(async (id) => {
      if (++reads === 2) throw outage;
      return get(id);
    });
    try {
      const err = await sandbox.listProcesses().catch((e: unknown) => e);
      expect(err).toBe(outage);
      expect(waits).toHaveLength(1);
      expect(waits[0]).toMatchObject({ from: "resuming", outcome: "failed" });
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps waiting when the sandbox pauses again and is resumed before its agent answers", async () => {
    const waits: PauseResumeWait[] = [];
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      { ...options, pauseResumeTimeoutMs: 5_000, onPauseResumeWait: (wait) => waits.push(wait) },
    );
    const record = cp.records.get(sandbox.id)!;
    record.status = "resuming";
    // The call's answer, the recheck's, then the readiness probe meets a VM going down again.
    agent.faults.push("sandbox_paused", "sandbox_paused", "unavailable");
    setTimeout(() => (record.status = "running"), 100);
    setTimeout(() => (record.status = "pausing"), 350);
    setTimeout(() => (record.status = "resuming"), 600);
    setTimeout(() => (record.status = "running"), 900);

    expect(await sandbox.listProcesses()).toEqual([]);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ from: "resuming", state: "running", outcome: "running" });
  });

  it("stops waiting when the cycle ends failed", async () => {
    const waits: PauseResumeWait[] = [];
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      { ...options, onPauseResumeWait: (wait) => waits.push(wait) },
    );
    const record = cp.records.get(sandbox.id)!;
    record.status = "resuming";
    agent.faults.push("sandbox_paused", "sandbox_paused");
    setTimeout(() => (record.status = "failed"), 300);

    const err = await sandbox.listProcesses().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxNotRunningError);
    expect(err).toMatchObject({ id: sandbox.id, state: "failed" });
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ from: "resuming", state: "failed", outcome: "not_running" });
  });

  it("replays once a retired socket's sandbox_paused when the control plane says running", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    cp.requests.length = 0;
    // The client redials once on its own; the second answer sends it to the control plane.
    agent.faults.push("sandbox_paused", "sandbox_paused");

    expect(await sandbox.listProcesses()).toEqual([]);
    expect(agentPaths().filter((p) => p === "/v1/processes").length).toBe(3);
    expect(cpCalls()).toEqual([`GET /api/v1/sandboxes/${sandbox.id}`]);
    expect(sandbox.state).toBe("running");
  });

  it("does not let a retired socket's sandbox_failed override a running control plane record", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    cp.requests.length = 0;
    agent.faults.push("sandbox_failed");

    const result = await sandbox.exec({ shell: "echo once" });
    expect(result.stdout).toBe("once\n");
    expect(agent.requests.filter(isExecStart)).toHaveLength(2);
    expect(cpCalls()).toEqual([`GET /api/v1/sandboxes/${sandbox.id}`]);
    expect(sandbox.state).toBe("running");
  });

  it("attaches to the started process when the output read hits a retired socket", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    cp.requests.length = 0;
    const marker = join(agent.fsRoot, "sandbox-tombstone-ran-once");
    agent.faults.push("pass", "sandbox_failed");

    const result = await sandbox.exec({ shell: `echo run >> ${marker}; sleep 0.2; cat ${marker}` });
    expect(result.stdout).toBe("run\n");
    expect(await readFile(marker, "utf8")).toBe("run\n");
    expect(agent.requests.filter(isExecStart)).toHaveLength(2);
    expect(cpCalls()).toEqual([`GET /api/v1/sandboxes/${sandbox.id}`]);
  });

  it("gives up after repeated retired-socket answers while the control plane says running", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    cp.requests.length = 0;
    agent.faults.push(
      "sandbox_failed",
      "sandbox_failed",
      "sandbox_failed",
      "sandbox_failed",
      "sandbox_failed",
    );

    const err = await sandbox.listProcesses().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxApiError);
    expect(err).toMatchObject({ code: "sandbox_failed" });
    expect(agentPaths().filter((p) => p === "/v1/processes").length).toBe(4);
    expect(cpCalls()).toHaveLength(4);
    expect(sandbox.state).toBe("running");
  });

  it("stops waiting for readiness when the sandbox pauses during connect", async () => {
    const seeded = cp.seed("running");
    const get = controlPlane.get.bind(controlPlane);
    const spy = vi.spyOn(controlPlane, "get").mockImplementation(async (id) => {
      const record = await get(id);
      cp.records.get(id)!.status = "paused";
      return record;
    });
    try {
      agent.faults.push("sandbox_paused", "sandbox_paused");
      const sandbox = await Sandbox.connect(controlPlane, seeded.id, options);
      expect(sandbox.state).toBe("paused");
      expect(agentPaths().filter((p) => p === "/v1/health")).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    { fault: "sandbox_paused", state: "paused" },
    { fault: "sandbox_failed", state: "failed" },
    { fault: "sandbox_deleted", state: "deleted" },
  ] as const)(
    "surfaces SandboxNotRunningError for $fault when the control plane says $state",
    async ({ fault, state }) => {
      const sandbox = await Sandbox.create(
        controlPlane,
        { image: "ubuntu-24.04", workload: "test" },
        options,
      );
      cp.records.get(sandbox.id)!.status = state;
      agent.faults.push(fault, fault);

      const err = await sandbox.exec({ shell: "echo nope" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SandboxNotRunningError);
      expect(err).toMatchObject({ id: sandbox.id, state });
      const cause = (err as SandboxNotRunningError).cause;
      expect(cause).toBeInstanceOf(SandboxApiError);
      expect(cause).toMatchObject({ code: fault, details: { vm_id: "vm-old" } });
      expect(sandbox.state).toBe(state);
    },
  );

  it("resumes an output stream after a retired socket's answer when the control plane says running", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    const process = await sandbox.startProcess({
      shell: "for i in 1 2 3; do echo tick $i; sleep 0.1; done",
    });
    cp.requests.length = 0;
    agent.faults.push("sandbox_failed");

    const chunks: string[] = [];
    for await (const chunk of sandbox.streamOutput(process.id, { follow: true })) {
      if (chunk.type === "stdout") chunks.push(new TextDecoder().decode(chunk.data));
    }
    expect(chunks.join("")).toBe("tick 1\ntick 2\ntick 3\n");
    expect(cpCalls()).toEqual([`GET /api/v1/sandboxes/${sandbox.id}`]);
  });

  it("rechecks but never replays a streaming upload", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    cp.requests.length = 0;
    agent.faults.push("reset");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("once"));
        controller.close();
      },
    });

    const err = await sandbox.writeFile("/once.txt", body).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxTransportError);
    expect(agentPaths().filter((p) => p.startsWith("/v1/fs/file")).length).toBe(1);
    expect(cpCalls()).toEqual([`GET /api/v1/sandboxes/${sandbox.id}`]);
  });

  it("does not retry more than once", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    agent.faults.push(...Array<"reset">(6).fill("reset"));

    const err = await sandbox.listProcesses().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxTransportError);
    expect(agentPaths().filter((p) => p === "/v1/processes").length).toBe(6);
  });

  it("passes agent errors through untouched", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    cp.requests.length = 0;
    const err = await sandbox.getProcess("missing").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxApiError);
    expect(err).toMatchObject({ code: "not_found" });
    expect(cpCalls()).toEqual([]);
  });

  it("resumes streamOutput from the last delivered offsets", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    await sandbox.startProcess({ shell: "printf abc; sleep 0.3; printf def" }, { processId: "p" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    agent.faults.push("cut-stream");

    const chunks: OutputChunk[] = [];
    for await (const chunk of sandbox.streamOutput("p", { follow: true })) {
      chunks.push(chunk);
    }

    expect(chunks.at(-1)).toMatchObject({ type: "exit", state: "exited", exitCode: 0 });
    const stdout = Buffer.concat(
      chunks.flatMap((c) => (c.type === "stdout" ? [c.data] : [])),
    ).toString();
    expect(stdout).toBe("abcdef");
    const outputRequests = agentPaths().filter((p) => p.startsWith("/v1/processes/p/output"));
    expect(outputRequests).toHaveLength(2);
    expect(outputRequests[1]).toContain("stdout_from=3");
  });

  it("does not resume a stream that hit the caller's idleTimeoutMs", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    await sandbox.startProcess({ shell: "echo hi; sleep 30" }, { processId: "quiet" });
    agent.faults.push("stall");

    const error = await (async () => {
      for await (const _ of sandbox.streamOutput("quiet", { follow: true, idleTimeoutMs: 100 }));
    })().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SandboxTransportError);
    expect(agentPaths().filter((p) => p.startsWith("/v1/processes/quiet/output"))).toHaveLength(1);
  });
});

describe("Sandbox.health", () => {
  it("probes the agent once and leaves the control plane alone when the probe fails", async () => {
    const sandbox = await Sandbox.create(
      controlPlane,
      { image: "ubuntu-24.04", workload: "test" },
      options,
    );
    cp.requests.length = 0;
    agent.faults.push("sandbox_paused", "sandbox_paused");

    await expect(sandbox.health()).rejects.toMatchObject({ code: "sandbox_paused" });
    expect(cp.requests).toHaveLength(0);
    await expect(sandbox.health()).resolves.toBeUndefined();
  });
});
