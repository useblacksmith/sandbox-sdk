/**
 * Machine images over the backend's `/api/v1/machines` (`Api\V1\MachinesController`), shaped
 * like `blacksmith image` (cli/cmd/image_run.go, image_publish.go): `run` starts a recipe's
 * script and returns a handle to follow or await it, and `publish` makes the run that succeeded
 * the image's next version.
 */
import * as z from "zod";
import {
  ControlPlaneError,
  ImageBuildError,
  type ImageBuildFailure,
  SandboxError,
} from "../errors.js";
import type {
  ImageRecipe,
  ImageRecord,
  ImageRun,
  ImageRunResult,
  ImageVersion,
  ImageWaitOptions,
  Images,
} from "../resources.js";
import type { OutputChunk, OutputExitChunk } from "../types.js";
import { toOutputChunk } from "./wire.js";

export type RequestFn = (
  method: "GET" | "POST" | "DELETE",
  path: string,
  json?: Record<string, unknown>,
  timeoutMs?: number,
  signal?: AbortSignal,
) => Promise<Record<string, unknown>>;

const BASE_PATH = "/api/v1/machines";
/** Run and publish boot a sandbox inside the request (MachineRunService::BOOT_WAIT_SECONDS is 60). */
const BOOT_TIMEOUT_MS = 120_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** MachineRunService::TRACE_MARKER's byte, which the CLI and dashboard drop before each `+`. */
const TRACE_MARKER = 0x1f;

/** The CLI's intervals: output fast while it flows, slower while the script is quiet. */
const polling = { outputBusyMs: 150, outputIdleMs: 600, buildMs: 5_000 };

const BuildState = z.enum(["queued", "building", "copying", "ready", "failed"]);

const Machine = z.object({
  id: z.string(),
  published_version: z.number().int().nullable(),
  build_status: BuildState.nullable(),
  build_error: z.string().nullable(),
  draft: z.object({
    name: z.string(),
    base: z.string(),
    architecture: z.string(),
    buildScript: z.string().nullable(),
  }),
});

/** MachineRunStatus. */
const Run = z.object({
  id: z.string(),
  machine_id: z.string(),
  image: z.string(),
  status: z.enum(["running", "succeeded", "failed", "errored", "stopped"]),
});

const Version = z.object({
  version: z.number().int(),
  build_status: BuildState,
  build_error: z.string().nullable(),
});

const Output = z.object({ events: z.array(z.unknown()) });

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new SandboxError(`invalid control plane ${what} response`, { cause: parsed.error });
  }
  return parsed.data;
}

function toImageRecord(raw: Record<string, unknown>): ImageRecord {
  const machine = parse(Machine, raw, "machine");
  const record: ImageRecord = {
    id: machine.id,
    name: machine.draft.name,
    base: machine.draft.base,
    architecture: machine.draft.architecture,
    buildScript: machine.draft.buildScript ?? "",
    raw,
  };
  if (machine.published_version !== null) {
    record.version = machine.published_version;
    record.ref = `bmi/${machine.draft.name}:${machine.published_version}`;
  }
  if (machine.build_status !== null) record.state = machine.build_status;
  if (machine.build_error !== null) record.error = machine.build_error;
  return record;
}

/** The CLI's describeMachineExit, from the run's exit chunk. */
function failureOf(exit: OutputExitChunk | undefined): ImageBuildFailure {
  if (exit?.timedOut) return { reason: "timed_out" };
  if (exit?.state === "exited" && exit.exitCode !== undefined) {
    return { reason: "exit_code", exitCode: exit.exitCode };
  }
  if (exit?.state === "lost") return { reason: "lost" };
  return { reason: "stopped" };
}

function describe(failure: ImageBuildFailure): string {
  switch (failure.reason) {
    case "exit_code":
      return `failed with exit code ${failure.exitCode}`;
    case "timed_out":
      return "timed out";
    case "lost":
      return "lost its sandbox";
    case "stopped":
      return "was stopped";
    case "build_failed":
      return `v${failure.version} failed to build: ${failure.error}`;
  }
}

function delay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class HttpMachineImages implements Images {
  constructor(private readonly request: RequestFn) {}

  async run(recipe: ImageRecipe, options: ImageWaitOptions = {}): Promise<ImageRun> {
    const { signal } = options;
    const body = {
      base: recipe.base,
      architecture: recipe.architecture,
      build_script: recipe.buildScript,
      variables: [
        ...Object.entries(recipe.variables ?? {}).map(([key, value]) => ({
          key,
          value,
          secret: false,
        })),
        ...Object.entries(recipe.secrets ?? {}).map(([key, value]) => ({
          key,
          value,
          secret: true,
        })),
      ],
    };
    const machine = (await this.find(recipe.name)) ?? (await this.createMachine(recipe.name, body));
    const { id } = parse(z.object({ id: z.string() }), machine, "machine");

    const runsPath = `${machinePath(id)}/runs`;
    const started = await this.request("POST", runsPath, body, BOOT_TIMEOUT_MS, signal);
    const run = parse(Run, started.run, "machine run");
    return new HttpImageRun(this, run.id, run.machine_id, run.image);
  }

  /** Follows the run's output to its exit, which is what settles the run's status on the backend. */
  async wait(runId: string, options: ImageWaitOptions = {}): Promise<ImageRunResult> {
    const { signal } = options;
    let exit: OutputExitChunk | undefined;
    for await (const chunk of this.streamOutput(runId, { signal })) {
      if (chunk.type === "exit") exit = chunk;
    }
    const fetched = await this.request("GET", runPath(runId), undefined, undefined, signal);
    const run = parse(Run, fetched.run, "machine run");
    if (run.status !== "succeeded") {
      const failure = failureOf(exit);
      throw new ImageBuildError(`run ${run.id} ${describe(failure)}`, run.id, failure);
    }
    return { id: run.id, imageId: run.machine_id, image: run.image, status: "succeeded" };
  }

  async publish(runId: string, options: ImageWaitOptions = {}): Promise<ImageVersion> {
    const { signal } = options;
    const run = await this.wait(runId, options);
    const versionsPath = `${machinePath(run.imageId)}/versions`;
    const published = await this.request(
      "POST",
      versionsPath,
      { run_id: run.id },
      BOOT_TIMEOUT_MS,
      signal,
    );
    let version = parse(Version, published.version, "machine version");
    while (version.build_status !== "ready" && version.build_status !== "failed") {
      await delay(polling.buildMs, signal);
      const polledPath = `${versionsPath}/${version.version}`;
      const polled = await this.request("GET", polledPath, undefined, undefined, signal);
      version = parse(Version, polled.version, "machine version");
    }
    if (version.build_status === "failed") {
      const failure: ImageBuildFailure = {
        reason: "build_failed",
        version: version.version,
        error: version.build_error ?? "unknown error",
      };
      throw new ImageBuildError(`${run.image} ${describe(failure)}`, run.id, failure);
    }
    return { version: version.version, ref: `bmi/${run.image}:${version.version}` };
  }

  async get(idOrName: string): Promise<ImageRecord> {
    if (UUID.test(idOrName)) {
      const body = await this.request("GET", machinePath(idOrName));
      return toImageRecord(asMachine(body.machine));
    }
    const found = await this.find(idOrName);
    if (found === undefined) {
      throw new ControlPlaneError(404, "not_found", `Image ${idOrName} not found`);
    }
    return toImageRecord(found);
  }

  async list(): Promise<ImageRecord[]> {
    return (await this.listRaw()).map(toImageRecord);
  }

  async delete(idOrName: string): Promise<void> {
    const { id } = await this.get(idOrName);
    await this.request("DELETE", machinePath(id));
  }

  private async listRaw(): Promise<Record<string, unknown>[]> {
    const { machines } = parse(
      z.object({ machines: z.array(z.record(z.string(), z.unknown())) }),
      await this.request("GET", BASE_PATH),
      "machine list",
    );
    return machines;
  }

  private async find(name: string): Promise<Record<string, unknown> | undefined> {
    return (await this.listRaw()).find((raw) => nameOf(raw) === name);
  }

  /** A concurrent first run can create the name between our list and create: use its machine. */
  private async createMachine(name: string, body: Record<string, unknown>): Promise<unknown> {
    try {
      return (await this.request("POST", BASE_PATH, { name, ...body })).machine;
    } catch (error) {
      if (!(error instanceof ControlPlaneError) || error.status !== 422 || !error.details?.name) {
        throw error;
      }
      const existing = await this.find(name);
      if (existing === undefined) throw error;
      return existing;
    }
  }

  /** The CLI's followMachineOutput, polling the backend until the run's exit event. */
  async *streamOutput(
    runId: string,
    options: ImageWaitOptions = {},
  ): AsyncGenerator<OutputChunk, void, undefined> {
    const { signal } = options;
    const to = { stdout: 0, stderr: 0 };
    for (;;) {
      const path = `${runPath(runId)}/output?stdout_from=${to.stdout}&stderr_from=${to.stderr}`;
      const read = await this.request("GET", path, undefined, undefined, signal);
      const { events } = parse(Output, read, "machine run output");
      for (const event of events) {
        const chunk = toOutputChunk(event);
        if (chunk.type === "exit") {
          yield chunk;
          return;
        }
        if (chunk.type === "gap") {
          to[chunk.stream] = Math.max(to[chunk.stream], chunk.to);
          yield chunk;
          continue;
        }
        to[chunk.type] = Math.max(to[chunk.type], chunk.offset + chunk.data.length);
        yield { ...chunk, data: chunk.data.filter((byte) => byte !== TRACE_MARKER) };
      }
      await delay(events.length > 0 ? polling.outputBusyMs : polling.outputIdleMs, signal);
    }
  }
}

class HttpImageRun implements ImageRun {
  readonly #images: HttpMachineImages;

  constructor(
    images: HttpMachineImages,
    readonly id: string,
    readonly imageId: string,
    readonly image: string,
  ) {
    this.#images = images;
  }

  wait(options?: ImageWaitOptions): Promise<ImageRunResult> {
    return this.#images.wait(this.id, options);
  }

  output(options?: ImageWaitOptions): AsyncIterable<OutputChunk> {
    return this.#images.streamOutput(this.id, options);
  }
}

function machinePath(id: string): string {
  return `${BASE_PATH}/${encodeURIComponent(id)}`;
}

function runPath(id: string): string {
  return `${BASE_PATH}/runs/${encodeURIComponent(id)}`;
}

function asMachine(value: unknown): Record<string, unknown> {
  return parse(z.record(z.string(), z.unknown()), value, "machine");
}

function nameOf(raw: Record<string, unknown>): string | undefined {
  const parsed = z.object({ draft: z.object({ name: z.string() }) }).safeParse(raw);
  return parsed.success ? parsed.data.draft.name : undefined;
}
