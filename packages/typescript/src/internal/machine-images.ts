/**
 * Machine images over the API's `/api/v1/machines`, shaped like `blacksmith image`: `run`
 * starts a recipe's script and returns a handle to follow or await it, and `publish` makes
 * the run that succeeded the image's next version.
 */
import * as z from "zod";
import {
  ApiError,
  BlacksmithError,
  ImageBuildError,
  type ImageBuildFailure,
  TimeoutError,
  TransportError,
} from "../errors.js";
import type { ImageRecipe, ImageRecord, ImageRun, ImageRunResult, Images } from "../resources.js";
import type { ImageRunOptions, OutputChunk, OutputExitChunk, RequestOptions } from "../types.js";
import { toOutputChunk } from "./wire.js";

export type RequestFn = (
  method: "GET" | "POST" | "DELETE",
  path: string,
  json?: Record<string, unknown>,
  options?: RequestOptions,
  headers?: Record<string, string>,
) => Promise<Record<string, unknown>>;

const BASE_PATH = "/api/v1/machines";
/** Run and publish boot a sandbox inside the request, which the API waits on for up to 60 seconds. */
const BOOT_TIMEOUT_MS = 120_000;
/** A timer can fire this long before `Date.now()` reaches the time it was set for. */
const TIMER_EARLY_MS = 5;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The byte the API puts before each `+` of a trace line; it is dropped from the output. */
const TRACE_MARKER = 0x1f;

/** Poll intervals: output fast while it flows, slower while the script is quiet. */
const polling = { outputBusyMs: 150, outputIdleMs: 600, buildMs: 5_000 };

const BuildState = z.enum(["queued", "building", "copying", "ready", "failed"]);

const Timestamp = z.iso.datetime({ offset: true }).transform((value) => new Date(value));

const Machine = z.object({
  id: z.string(),
  published_version: z.number().int().nullable(),
  created_at: Timestamp,
  updated_at: Timestamp,
  last_published_at: Timestamp.nullable(),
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
  /** The run whose sandbox is the version's build. */
  run_id: z.string().nullable(),
});

const Output = z.object({ events: z.array(z.unknown()) });

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new BlacksmithError(`invalid control plane ${what} response`, { cause: parsed.error });
  }
  return parsed.data;
}

function toImageRecord(raw: Record<string, unknown>): ImageRecord {
  const machine = parse(Machine, raw, "machine");
  const record: ImageRecord = {
    id: machine.id,
    name: machine.draft.name,
    base: machine.draft.base,
    arch: machine.draft.architecture,
    buildScript: machine.draft.buildScript ?? "",
    createdAt: machine.created_at,
    updatedAt: machine.updated_at,
  };
  if (machine.published_version !== null) {
    record.version = machine.published_version;
    record.ref = `bmi/${machine.draft.name}`;
  }
  if (machine.last_published_at !== null) record.lastPublishedAt = machine.last_published_at;
  return record;
}

/** What the run's exit chunk says about how it ended. */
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
    case "replaced":
      return `v${failure.version} was replaced by another publish before this run's build was seen to end`;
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

/** One `run`, `wait`, `publish` or `output` call: its signal, and when its `timeoutMs` ends. */
interface Wait {
  signal: AbortSignal | undefined;
  timeoutMs: number;
  /** `Infinity` without a `timeoutMs`. */
  cutoff: number;
  /** What the call waits for, for its timeout error. */
  what: string;
}

function waitFor(what: string, options: RequestOptions): Wait {
  const timeoutMs = options.timeoutMs ?? 0;
  const cutoff = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
  return { signal: options.signal, timeoutMs, cutoff, what };
}

function timedOut(wait: Wait, cause?: unknown): TimeoutError {
  return new TimeoutError(`${wait.what} took longer than ${wait.timeoutMs}ms`, wait.timeoutMs, {
    cause,
  });
}

export class HttpMachineImages implements Images {
  /** The boot request's timeout: the client's when that is longer or disabled. */
  private readonly bootTimeoutMs: number;

  constructor(
    private readonly request: RequestFn,
    /** The client's per-request timeout; `0` is none. */
    private readonly requestTimeoutMs: number,
  ) {
    this.bootTimeoutMs = requestTimeoutMs > 0 ? Math.max(BOOT_TIMEOUT_MS, requestTimeoutMs) : 0;
  }

  async run(recipe: ImageRecipe, options: ImageRunOptions = {}): Promise<ImageRun> {
    const wait = waitFor(`starting a run of image ${recipe.name}`, options);
    const body = {
      base: recipe.base,
      architecture: recipe.arch,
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
    const machine =
      (await this.findWithin(wait, recipe.name)) ??
      (await this.createMachine(recipe.name, body, wait));
    const { id } = parse(z.object({ id: z.string() }), machine, "machine");

    const runsPath = `${machinePath(id)}/runs`;
    const headers: Record<string, string> = {};
    if (options.idempotencyKey !== undefined) headers["Idempotency-Key"] = options.idempotencyKey;
    const started = await this.send(wait, "POST", runsPath, body, this.bootTimeoutMs, headers);
    const run = parse(Run, started.run, "machine run");
    return new HttpImageRun(this, run.id, run.machine_id, run.image);
  }

  /** Follows the run's output to its exit, which is what settles the run's status. */
  wait(runId: string, options: RequestOptions = {}): Promise<ImageRunResult> {
    return this.settle(runId, waitFor(`run ${runId}`, options));
  }

  private async settle(runId: string, wait: Wait): Promise<ImageRunResult> {
    let exit: OutputExitChunk | undefined;
    for await (const chunk of this.follow(runId, wait)) {
      if (chunk.type === "exit") exit = chunk;
    }
    const fetched = await this.send(wait, "GET", runPath(runId));
    const run = parse(Run, fetched.run, "machine run");
    if (run.status !== "succeeded") {
      const failure = failureOf(exit);
      throw new ImageBuildError(`run ${run.id} ${describe(failure)}`, run.id, failure);
    }
    return { id: run.id, imageId: run.machine_id, image: run.image };
  }

  async publish(runId: string, options: RequestOptions = {}): Promise<string> {
    const wait = waitFor(`publishing run ${runId}`, options);
    const run = await this.settle(runId, wait);
    const versionsPath = `${machinePath(run.imageId)}/versions`;
    const body = { run_id: run.id };
    const published = await this.send(wait, "POST", versionsPath, body, this.bootTimeoutMs);
    let version = parse(Version, published.version, "machine version");
    while (version.build_status !== "ready" && version.build_status !== "failed") {
      await this.pause(wait, polling.buildMs);
      const polledPath = `${versionsPath}/${version.version}`;
      const polled = await this.send(wait, "GET", polledPath);
      version = parse(Version, polled.version, "machine version");
      // A failed version's number goes to the next publish, so the version polled may now be another run's.
      if (version.run_id !== run.id) {
        const failure: ImageBuildFailure = { reason: "replaced", version: version.version };
        throw new ImageBuildError(`${run.image} ${describe(failure)}`, run.id, failure);
      }
    }
    if (version.build_status === "failed") {
      const failure: ImageBuildFailure = {
        reason: "build_failed",
        version: version.version,
        error: version.build_error ?? "unknown error",
      };
      throw new ImageBuildError(`${run.image} ${describe(failure)}`, run.id, failure);
    }
    return `bmi/${run.image}`;
  }

  async get(idOrName: string, options?: RequestOptions): Promise<ImageRecord> {
    if (UUID.test(idOrName)) {
      const body = await this.request("GET", machinePath(idOrName), undefined, options);
      return toImageRecord(asMachine(body.machine));
    }
    const found = await this.find(idOrName, options);
    if (found === undefined) {
      throw new ApiError({
        source: "control_plane",
        status: 404,
        code: "not_found",
        message: `Image ${idOrName} not found`,
      });
    }
    return toImageRecord(found);
  }

  async list(options?: RequestOptions): Promise<ImageRecord[]> {
    return (await this.listRaw(options)).map(toImageRecord);
  }

  async delete(idOrName: string, options?: RequestOptions): Promise<void> {
    const { id } = await this.get(idOrName, options);
    await this.request("DELETE", machinePath(id), undefined, options);
  }

  private async listRaw(options?: RequestOptions): Promise<Record<string, unknown>[]> {
    return machinesOf(await this.request("GET", BASE_PATH, undefined, options));
  }

  private async findWithin(wait: Wait, name: string): Promise<Record<string, unknown> | undefined> {
    const machines = machinesOf(await this.send(wait, "GET", BASE_PATH));
    return machines.find((raw) => nameOf(raw) === name);
  }

  /** A request inside `wait`: cut at the client's timeout, or `timeoutMs`, and at the wait's end. */
  private async send(
    wait: Wait,
    method: "GET" | "POST",
    path: string,
    json?: Record<string, unknown>,
    timeoutMs = this.requestTimeoutMs,
    headers?: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const left = wait.cutoff - Date.now();
    if (left <= 0) throw timedOut(wait);
    const bounded = timeoutMs > 0 ? Math.min(timeoutMs, left) : left;
    const options = { signal: wait.signal, timeoutMs: bounded === Infinity ? 0 : bounded };
    try {
      return await this.request(method, path, json, options, headers);
    } catch (error) {
      const cutByWait = Date.now() >= wait.cutoff - TIMER_EARLY_MS;
      if ((error instanceof TransportError || error instanceof TimeoutError) && cutByWait)
        throw timedOut(wait, error);
      throw error;
    }
  }

  /** Sleeps between polls; a wait that ends first throws its timeout. */
  private async pause(wait: Wait, ms: number): Promise<void> {
    const left = wait.cutoff - Date.now();
    await delay(Math.max(0, Math.min(ms, left)), wait.signal);
    if (left <= ms) throw timedOut(wait);
  }

  private async find(
    name: string,
    options?: RequestOptions,
  ): Promise<Record<string, unknown> | undefined> {
    return (await this.listRaw(options)).find((raw) => nameOf(raw) === name);
  }

  /** A concurrent first run can create the name between our list and create: use its machine. */
  private async createMachine(
    name: string,
    body: Record<string, unknown>,
    wait: Wait,
  ): Promise<unknown> {
    try {
      return (await this.send(wait, "POST", BASE_PATH, { name, ...body })).machine;
    } catch (error) {
      if (
        !(error instanceof ApiError && error.source === "control_plane") ||
        error.status !== 422 ||
        !error.details?.name
      ) {
        throw error;
      }
      const existing = await this.findWithin(wait, name);
      if (existing === undefined) throw error;
      return existing;
    }
  }

  /** Polls the API for the run's output until its exit event. */
  async *streamOutput(
    runId: string,
    options: RequestOptions = {},
  ): AsyncGenerator<OutputChunk, void, undefined> {
    yield* this.follow(runId, waitFor(`the output of run ${runId}`, options));
  }

  private async *follow(runId: string, wait: Wait): AsyncGenerator<OutputChunk, void, undefined> {
    const to = { stdout: 0, stderr: 0 };
    for (;;) {
      const path = `${runPath(runId)}/output?stdout_from=${to.stdout}&stderr_from=${to.stderr}`;
      const read = await this.send(wait, "GET", path);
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
      await this.pause(wait, events.length > 0 ? polling.outputBusyMs : polling.outputIdleMs);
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

  wait(options?: RequestOptions): Promise<ImageRunResult> {
    return this.#images.wait(this.id, options);
  }

  output(options?: RequestOptions): AsyncIterable<OutputChunk> {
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

function machinesOf(body: Record<string, unknown>): Record<string, unknown>[] {
  const List = z.object({ machines: z.array(z.record(z.string(), z.unknown())) });
  return parse(List, body, "machine list").machines;
}

function nameOf(raw: Record<string, unknown>): string | undefined {
  const parsed = z.object({ draft: z.object({ name: z.string() }) }).safeParse(raw);
  return parsed.success ? parsed.data.draft.name : undefined;
}
