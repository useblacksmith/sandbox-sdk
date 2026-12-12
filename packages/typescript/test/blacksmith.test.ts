import { inspect } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Blacksmith } from "../src/index.js";
import type { SandboxAttachOptions } from "../src/internal/index.js";
import { FakeAgent } from "./fake-agent.js";
import { FakeControlPlane } from "./fake-control-plane.js";

let agent: FakeAgent;
let cp: FakeControlPlane;

beforeAll(async () => {
  agent = await new FakeAgent().start();
  cp = await new FakeControlPlane().start();
  cp.onMint = (token) => agent.validTokens.add(token);
});
afterAll(async () => {
  await agent.stop();
  await cp.stop();
});
afterEach(() => {
  vi.unstubAllEnvs();
  cp.records.clear();
  cp.snapshots.clear();
  cp.requests.length = 0;
});

const sandboxOptions = (): SandboxAttachOptions => ({
  agentBaseUrl: () => agent.url,
  readyTimeoutMs: 5_000,
});

describe("Blacksmith", () => {
  it("reads the API key from BLACKSMITH_API_KEY", async () => {
    vi.stubEnv("BLACKSMITH_API_KEY", cp.apiKey);
    const bs = new Blacksmith({ baseUrl: cp.url });

    const sandbox = await bs.sandboxes.create(
      { image: "ubuntu24", workload: "test" },
      sandboxOptions(),
    );

    expect(await bs.sandboxes.get(sandbox.id)).toMatchObject({ id: sandbox.id, state: "running" });
  });

  it("generates the process id even when the options carry a processId", async () => {
    const bs = new Blacksmith({ apiKey: cp.apiKey, baseUrl: cp.url });
    const sandbox = await bs.sandboxes.create(
      { image: "ubuntu24", workload: "test" },
      sandboxOptions(),
    );
    const options = { timeoutMs: 5_000, processId: "chosen" };

    const process = await sandbox.startProcess({ shell: "sleep 30" }, options);
    await sandbox.exec({ cmd: ["true"] }, options);

    expect(process.id).toMatch(/^proc-[0-9a-f-]{36}$/);
    expect(agent.requests.map((r) => r.path)).not.toContain("/v1/processes/chosen");
    await sandbox.killProcess(process.id);
  });

  it("throws without an API key", () => {
    vi.stubEnv("BLACKSMITH_API_KEY", "");

    expect(() => new Blacksmith()).toThrow("apiKey is required");
  });

  it("connects without minting a second token for a sandbox it created", async () => {
    const bs = new Blacksmith({ apiKey: cp.apiKey, baseUrl: cp.url });
    const created = await bs.sandboxes.create(
      { image: "ubuntu24", workload: "test" },
      sandboxOptions(),
    );

    const connected = await bs.sandboxes.connect(created.id, sandboxOptions());

    expect((await connected.exec({ cmd: ["true"] })).exitCode).toBe(0);
    expect(cp.requests.filter((r) => r.path.endsWith("/tokens"))).toHaveLength(0);
  });

  it("shows no agent token when a created sandbox is printed or serialized", async () => {
    const bs = new Blacksmith({ apiKey: cp.apiKey, baseUrl: cp.url });
    const before = new Set(agent.validTokens);

    const sandbox = await bs.sandboxes.create(
      { image: "ubuntu24", workload: "test" },
      sandboxOptions(),
    );

    const minted = [...agent.validTokens].filter((token) => !before.has(token));
    expect(minted).toHaveLength(1);
    const printed = inspect(sandbox, { depth: null, showHidden: true }) + JSON.stringify(sandbox);
    expect(printed).not.toContain(minted[0]);
    expect((await sandbox.exec({ cmd: ["true"] })).exitCode).toBe(0);
  });

  it("lists and deletes sandboxes, and snapshots a paused one", async () => {
    const bs = new Blacksmith({ apiKey: cp.apiKey, baseUrl: cp.url });
    const running = cp.seed("running");
    const paused = cp.seed("paused");

    expect((await bs.sandboxes.list()).items.map((s) => s.id).sort()).toEqual(
      [running.id, paused.id].sort(),
    );
    const snapshot = await bs.snapshots.create({ sandbox: paused.id });
    expect(snapshot.sandboxId).toBe(paused.id);
    expect((await bs.sandboxes.delete(running.id)).id).toBe(running.id);
  });

  const listQueries = () =>
    cp.requests.filter((r) => r.method === "GET" && !r.path.includes("/sbx-")).map((r) => r.query);

  it("iterates every sandbox, requesting a page only when the loop reaches it", async () => {
    const bs = new Blacksmith({ apiKey: cp.apiKey, baseUrl: cp.url });
    const ids = [cp.seed().id, cp.seed().id, cp.seed().id, cp.seed().id, cp.seed().id];

    const list = bs.sandboxes.list({ limit: 2 });
    expect(listQueries()).toEqual([]);

    const seen: string[] = [];
    for await (const sandbox of list) {
      seen.push(sandbox.id);
      if (seen.length === 3) break;
    }

    expect(seen).toEqual(ids.slice(0, 3));
    expect(listQueries()).toEqual(["?limit=2", "?limit=2&cursor=2"]);
  });

  it("reads the first page once, whether awaited or iterated", async () => {
    const bs = new Blacksmith({ apiKey: cp.apiKey, baseUrl: cp.url });
    const ids = [cp.seed().id, cp.seed().id, cp.seed().id];

    const list = bs.sandboxes.list({ limit: 2 });
    const first = await list;
    const again = await list;
    const all: string[] = [];
    for await (const sandbox of list) all.push(sandbox.id);

    expect(again).toBe(first);
    expect(first.items.map((s) => s.id)).toEqual(ids.slice(0, 2));
    expect(all).toEqual(ids);
    expect(listQueries()).toEqual(["?limit=2", "?limit=2&cursor=2"]);
  });

  it("steps through pages by hand and refuses to step past the last", async () => {
    const bs = new Blacksmith({ apiKey: cp.apiKey, baseUrl: cp.url });
    const ids = [cp.seed().id, cp.seed().id, cp.seed().id];

    const first = await bs.sandboxes.list({ limit: 2 });
    expect(first.hasNextPage()).toBe(true);
    const last = await first.getNextPage();

    expect(last.items.map((s) => s.id)).toEqual(ids.slice(2));
    expect(last.hasNextPage()).toBe(false);
    expect(last.nextCursor).toBeUndefined();
    await expect(last.getNextPage()).rejects.toThrow("last page");
  });

  it("resumes from a cursor and keeps the filters on later pages", async () => {
    const bs = new Blacksmith({ apiKey: cp.apiKey, baseUrl: cp.url });
    const ids = [cp.seed("paused").id, cp.seed("paused").id, cp.seed("paused").id];
    cp.seed("running");
    const { nextCursor } = await bs.sandboxes.list({ state: "paused", limit: 1 });
    cp.requests.length = 0;

    const rest: string[] = [];
    for await (const sandbox of bs.sandboxes.list({
      state: "paused",
      limit: 1,
      cursor: nextCursor,
    }))
      rest.push(sandbox.id);

    expect(rest).toEqual(ids.slice(1));
    expect(listQueries()).toEqual([
      "?status=paused&limit=1&cursor=1",
      "?status=paused&limit=1&cursor=2",
    ]);
  });

  it("rejects an awaited or iterated list when the first page fails", async () => {
    const bs = new Blacksmith({ apiKey: "wrong", baseUrl: cp.url });

    const list = bs.sandboxes.list();

    await expect(list).rejects.toMatchObject({ status: 401 });
    await expect(list[Symbol.asyncIterator]().next()).rejects.toMatchObject({ status: 401 });
    expect(listQueries()).toHaveLength(1);
  });

  it("iterates every snapshot across pages", async () => {
    const bs = new Blacksmith({ apiKey: cp.apiKey, baseUrl: cp.url });
    const a = cp.seedSnapshot(cp.seed("paused"));
    const b = cp.seedSnapshot(cp.seed("paused"));

    const seen: string[] = [];
    for await (const snapshot of bs.snapshots.list({ limit: 1 })) seen.push(snapshot.id);

    expect(seen).toEqual([a.id, b.id]);
  });

  it("sends API and sandbox requests through the fetch given to Blacksmith", async () => {
    const urls: string[] = [];
    const recording: typeof fetch = (input, init) => {
      urls.push(String(input));
      return fetch(input, init);
    };
    const bs = new Blacksmith({ apiKey: cp.apiKey, baseUrl: cp.url, fetch: recording });

    const sandbox = await bs.sandboxes.create(
      { image: "ubuntu24", workload: "test" },
      sandboxOptions(),
    );
    await sandbox.exec({ cmd: ["true"] });

    expect(urls.some((url) => url.startsWith(cp.url))).toBe(true);
    expect(urls.some((url) => url.startsWith(agent.url))).toBe(true);
  });

  it("sends one sandbox's own requests through the fetch in its options", async () => {
    const apiUrls: string[] = [];
    const sandboxUrls: string[] = [];
    const record =
      (urls: string[]): typeof fetch =>
      (input, init) => {
        urls.push(String(input));
        return fetch(input, init);
      };
    const bs = new Blacksmith({ apiKey: cp.apiKey, baseUrl: cp.url, fetch: record(apiUrls) });

    const sandbox = await bs.sandboxes.create(
      { image: "ubuntu24", workload: "test" },
      { ...sandboxOptions(), fetch: record(sandboxUrls) },
    );
    await sandbox.exec({ cmd: ["true"] });

    expect(apiUrls.every((url) => url.startsWith(cp.url))).toBe(true);
    expect(sandboxUrls.length).toBeGreaterThan(0);
    expect(sandboxUrls.every((url) => url.startsWith(agent.url))).toBe(true);
  });
});
