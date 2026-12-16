import {
  ExecDeadlineError,
  IdleTimeoutError,
  isNoResponse,
  SandboxClient,
  newExecProcessId,
  newProcessId,
  type AgentRequest,
  type AgentRequestOptions,
  type AgentResponse,
} from "./client.js";
import { terminalFailureRecord } from "./control-plane.js";
import type { CreatedSandboxRecord, SandboxControlPlane } from "./control-plane.js";
import { ApiError, SandboxError, TimeoutError, TransportError } from "../errors.js";
import type { SandboxCreateOptions, SandboxRecord } from "../resources.js";
import { SandboxNotRunningError, type Sandbox as PublicSandbox } from "../sandbox.js";
import { isSandboxGone } from "./errors.js";
import { sandboxTokens, type SandboxTokens, type SharedToken } from "./token-cache.js";
import type { TokenProvider } from "./token.js";
import type {
  ExecOptions,
  ExecResult,
  FileContent,
  FileInfo,
  FileStream,
  OutputChunk,
  PortExposure,
  Process,
  ProcessSpec,
  RequestOptions,
  StartProcessOptions,
  StreamOutputOptions,
  StreamRequestOptions,
  WriteFileBody,
  WriteFileOptions,
} from "../types.js";

/** A failure that warrants asking the control plane what the sandbox is doing. */
type RecheckCause = TransportError | TimeoutError | ApiError;

/** One wait inside an agent call for a pause → resume cycle the control plane reported. */
export interface PauseResumeWait {
  id: string;
  /** The state the recheck found: `pausing`, `paused`, `resuming` or `starting`. */
  from: string;
  /** The state the wait ended on. */
  state: string;
  /**
   * `running`: the call replays; `not_running`: the cycle settled in `paused` or a terminal
   * state; `timeout`: it outlived the 30s the wait is given; `aborted`: the caller's signal fired;
   * `failed`: a control-plane poll failed, so how the cycle went is unknown.
   */
  outcome: "running" | "not_running" | "timeout" | "aborted" | "failed";
  waitedMs: number;
}

export interface SandboxAttachOptions {
  /** Sends this sandbox's requests to the sandbox itself. Default: the runtime's fetch. */
  fetch?: typeof globalThis.fetch;
  /**
   * Per-request timeout (ms) for this sandbox's requests to the sandbox itself, and the
   * default bound on a whole `create`, `connect`, `pause` or `resume`. Default 30s.
   */
  timeoutMs?: number;
  /** Called once per pause → resume wait with how it ended, so the caller can chart the cycle SLO. */
  onPauseResumeWait?: (wait: PauseResumeWait) => void;
}

/**
 * How long an agent call that finds the sandbox mid pause → resume cycle (`pausing`,
 * `resuming`, `starting`) waits for `running` and a healthy agent before failing with
 * `TimeoutError`. A cycle that settles in `paused` fails at once: only `resume()`
 * brings it back. The cycle SLO: production pauses settle in p99 14s and resumes report
 * running in p99 6.4s (2026-10).
 */
const PAUSE_RESUME_TIMEOUT_MS = 30_000;
const DEFAULT_LIFECYCLE_TIMEOUT_MS = 30_000;
// A failed create waits for its delete, so the caller hears back at most this long after its deadline.
const CLEANUP_TIMEOUT_MS = 5_000;
const TIMER_EARLY_MS = 5;
/** A pause or resume settles in seconds, so a longer poll gap would dominate what the caller waits. */
const SETTLE_POLL_MAX_MS = 1_000;
/**
 * How many times a call is replayed after a retired socket answered for a sandbox the
 * control plane says is running. Each such answer closes the connection that carried it,
 * so every replay retires one more pooled connection to the old host.
 */
const GONE_REPLAYS = 3;
const READY_POLL_BASE_MS = 250;
const READY_POLL_MAX_MS = 5_000;

/** The record a sandbox keeps: the token `create` returned lives only in the token cache. */
function withoutToken(created: CreatedSandboxRecord): SandboxRecord {
  const record: CreatedSandboxRecord = { ...created };
  delete record.token;
  delete record.replayed;
  return record;
}

/**
 * One sandbox seen through both clients: lifecycle via `SandboxControlPlane`,
 * everything else via `SandboxClient`. Agent calls that fail at the transport
 * level re-check the control plane: a sandbox that is not `running` raises
 * `SandboxNotRunningError`; a running one gets the call retried once.
 */
export class Sandbox implements PublicSandbox {
  readonly id: string;
  readonly #client: SandboxClient;
  readonly #cp: SandboxControlPlane;
  #record: SandboxRecord;
  readonly #lifecycleTimeoutMs: number;
  readonly #onPauseResumeWait: ((wait: PauseResumeWait) => void) | undefined;

  private constructor(
    cp: SandboxControlPlane,
    record: SandboxRecord,
    client: SandboxClient,
    options: SandboxAttachOptions,
  ) {
    this.#cp = cp;
    this.id = record.id;
    this.#record = record;
    this.#client = client;
    this.#lifecycleTimeoutMs = options.timeoutMs ?? DEFAULT_LIFECYCLE_TIMEOUT_MS;
    this.#onPauseResumeWait = options.onPauseResumeWait;
  }

  static async create(
    cp: SandboxControlPlane,
    createOptions: SandboxCreateOptions,
    options: SandboxAttachOptions = {},
    requestOptions: RequestOptions = {},
  ): Promise<Sandbox> {
    const wait = lifecycleWait(options, requestOptions);
    let record: CreatedSandboxRecord;
    try {
      record = await cp.create(createOptions, { signal: wait.signal, timeoutMs: wait.timeoutMs });
    } catch (error) {
      const failed = terminalFailureRecord(error);
      if (failed) throw new SandboxNotRunningError(failed, { cause: error });
      // The request may have reached the API, and without a record there is no id to delete.
      const maybeCreated =
        "no response to the create request, so a sandbox may have been created: " +
        "look for it with sandboxes.list()";
      if (error instanceof TimeoutError) {
        throw new TimeoutError(`${maybeCreated} (${error.message})`, error.timeoutMs, {
          cause: error.cause,
        });
      }
      if (error instanceof TransportError) {
        throw new TransportError(
          error.method,
          error.url,
          error.attempts,
          new Error(maybeCreated, { cause: error.cause }),
        );
      }
      throw error;
    }
    if (
      createOptions.idleDeleteTimeoutSeconds !== undefined &&
      record.idleDeleteTimeoutSeconds !== createOptions.idleDeleteTimeoutSeconds
    ) {
      // A fresh allocation without the policy would never be deleted. A keyed create may return
      // a sandbox another caller already holds, so delete it only when the record is known new.
      const fresh = createOptions.idempotencyKey === undefined || record.replayed === false;
      if (fresh)
        await cp.delete(record.id, { timeoutMs: CLEANUP_TIMEOUT_MS }).catch(() => undefined);
      throw new SandboxError("control plane did not accept idle deletion policy");
    }
    try {
      return await Sandbox.#attach(cp, record, options, wait);
    } catch (error) {
      // The caller never gets a handle, so a freshly allocated VM would leak. A keyed create
      // may have replayed a record another caller already holds, so leave it alone.
      if (
        createOptions.idempotencyKey === undefined &&
        !(error instanceof SandboxNotRunningError && error.state === "failed")
      ) {
        await cp.delete(record.id, { timeoutMs: CLEANUP_TIMEOUT_MS }).catch(() => undefined);
      }
      throw error;
    }
  }

  static async connect(
    cp: SandboxControlPlane,
    id: string,
    options: SandboxAttachOptions = {},
    requestOptions: RequestOptions = {},
  ): Promise<Sandbox> {
    const wait = lifecycleWait(options, requestOptions);
    const record = await cp.get(id, { signal: wait.signal, timeoutMs: wait.timeoutMs });
    return Sandbox.#attach(cp, record, options, wait);
  }

  static async #attach(
    cp: SandboxControlPlane,
    record: CreatedSandboxRecord,
    options: SandboxAttachOptions,
    wait: LifecycleWait,
  ): Promise<Sandbox> {
    // The control plane still mints tokens for a `deleting` record whose VM is already gone.
    if (isTerminal(record.state)) throw new SandboxNotRunningError(record);
    const tokens = sandboxTokens(cp);
    let attached: SharedToken;
    // Handles share one mint per sandbox, so it gets this call's remaining time but not its
    // signal, and the race below is what stops this call.
    const timeout = new AbortController();
    const timer = abortAt(timeout, wait.cutoff);
    const mintSignal = wait.signal
      ? AbortSignal.any([wait.signal, timeout.signal])
      : timeout.signal;
    try {
      attached = record.token
        ? tokens.remember(record.id, record.token)
        : await raceAbort(
            tokens.reuse(record.id, undefined, { timeoutMs: remainingMs(wait.cutoff) }),
            mintSignal,
          );
    } catch (error) {
      if (wait.signal?.aborted) throw wait.signal.reason;
      if (timeout.signal.aborted || cutAt(wait.cutoff, error)) {
        throw new TimeoutError(
          `no token for sandbox ${record.id} within ${wait.timeoutMs}ms`,
          wait.timeoutMs,
          { cause: error },
        );
      }
      const failed = terminalFailureRecord(error);
      if (failed) {
        if (failed.id !== record.id) throw error;
        throw new SandboxNotRunningError(failed, { cause: error });
      }
      if (
        error instanceof ApiError &&
        error.source === "control_plane" &&
        error.status === 409 &&
        error.code === "invalid_state" &&
        error.sandboxState === "failed"
      ) {
        const refreshed = await cp
          .get(record.id, { signal: wait.signal, timeoutMs: remainingMs(wait.cutoff) })
          .catch(() => undefined);
        wait.signal?.throwIfAborted();
        if (refreshed && isTerminal(refreshed.state)) {
          throw new SandboxNotRunningError(refreshed, { cause: error });
        }
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
    const client = new SandboxClient({
      fetch: options.fetch,
      timeoutMs: options.timeoutMs,
      baseUrl: `https://${attached.token.hostname}/v1`,
      tokenProvider: sharedTokenProvider(tokens, record.id, attached),
    });
    const sandbox = new Sandbox(cp, withoutToken(record), client, options);
    // A pausing or paused VM is unreachable until `resume()`, so there is no agent to wait for.
    if (!isPaused(record.state)) {
      await sandbox.#waitReachable(wait);
    }
    return sandbox;
  }

  get state(): SandboxRecord["state"] {
    return this.#record.state;
  }

  get lastError(): SandboxRecord["lastError"] {
    return this.#record.lastError;
  }

  async refresh(options?: RequestOptions): Promise<SandboxRecord> {
    this.#record = await this.#cp.get(this.id, options);
    return this.#record;
  }

  async pause(options: RequestOptions = {}): Promise<SandboxRecord> {
    const { signal, timeoutMs = this.#lifecycleTimeoutMs } = options;
    const cutoff = cutoffAfter(timeoutMs);
    try {
      await this.requestPause({ signal, timeoutMs });
    } catch (error) {
      if (!cutAt(cutoff, error)) throw error;
      throw this.#unsettled("paused", timeoutMs, error);
    }
    await this.#settle("paused", ["pausing"], cutoff, timeoutMs, signal);
    return this.#record;
  }

  async resume(options: RequestOptions = {}): Promise<SandboxRecord> {
    const { signal, timeoutMs = this.#lifecycleTimeoutMs } = options;
    const cutoff = cutoffAfter(timeoutMs);
    try {
      await this.requestResume({ signal, timeoutMs });
    } catch (error) {
      if (!cutAt(cutoff, error)) throw error;
      throw this.#unsettled("running", timeoutMs, error);
    }
    await this.#settle("running", ["resuming", "starting"], cutoff, timeoutMs, signal);
    // The resume lands on another host as often as not; pooled connections point at the old one.
    this.#client.redial();
    await this.#waitReachable({ signal, timeoutMs, cutoff });
    if (this.#record.state !== "running") throw new SandboxNotRunningError(this.#record);
    return this.#record;
  }

  /** Waits for the agent to answer, giving up at `cutoff` even when a request stalls. */
  async #waitReachable({ signal, timeoutMs, cutoff }: LifecycleWait): Promise<void> {
    // The same allowance #settle gives its last state read, so a stalled health check or state
    // read cannot hold the call past it.
    const timeout = new AbortController();
    const timer = abortAt(timeout, cutoff + READY_POLL_BASE_MS);
    const waitSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
    try {
      await raceAbort(this.#waitUntilReady(timeoutMs, waitSignal, cutoff), waitSignal);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (!timeout.signal.aborted) throw error;
      throw this.#unreachable(timeoutMs, error);
    } finally {
      clearTimeout(timer);
    }
  }

  #unreachable(timeoutMs: number, cause: unknown): TimeoutError {
    return new TimeoutError(
      `sandbox ${this.id} (${this.#record.state}) not reachable within ${timeoutMs}ms`,
      timeoutMs,
      { cause },
    );
  }

  /** The sandbox left the transition to `target` for a state that will not reach it. */
  #leftTransition(target: SandboxRecord["state"]): SandboxError {
    const message = `sandbox ${this.id} is ${this.#record.state}, not ${target}: it left the transition`;
    return target === "running"
      ? new SandboxNotRunningError(this.#record, { cause: new SandboxError(message) })
      : new SandboxError(message);
  }

  #unsettled(target: SandboxRecord["state"], timeoutMs: number, cause?: unknown): TimeoutError {
    return new TimeoutError(
      `sandbox ${this.id} is ${this.#record.state}, not ${target}: not settled within ${timeoutMs}ms`,
      timeoutMs,
      { cause },
    );
  }

  async requestPause(options?: RequestOptions): Promise<SandboxRecord> {
    this.#record = await this.#cp.pause(this.id, options);
    return this.#record;
  }

  async requestResume(options?: RequestOptions): Promise<SandboxRecord> {
    try {
      this.#record = await this.#cp.resume(this.id, options);
      return this.#record;
    } catch (error) {
      const failed = terminalFailureRecord(error);
      if (failed && failed.id === this.id) {
        this.#record = { ...this.#record, state: failed.state, lastError: failed.lastError };
        throw new SandboxNotRunningError(this.#record, { cause: error });
      }
      throw error;
    }
  }

  /**
   * Polls the record until it reaches `target`. A state outside `passing` means something
   * else changed the sandbox, so waiting longer would not reach `target`.
   */
  async #settle(
    target: SandboxRecord["state"],
    passing: readonly SandboxRecord["state"][],
    deadline: number,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const unsettled = () => this.#unsettled(target, timeoutMs);
    const timeout = new AbortController();
    const timer = abortAt(timeout, Math.max(deadline, Date.now()) + READY_POLL_BASE_MS);
    const waitSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
    try {
      for (let attempt = 0; this.#record.state !== target; attempt++) {
        if (!passing.includes(this.#record.state)) throw this.#leftTransition(target);
        const left = deadline - Date.now();
        if (left <= 0) throw unsettled();
        const delay = Math.min(left, SETTLE_POLL_MAX_MS, READY_POLL_BASE_MS * 2 ** attempt);
        try {
          await sleep(delay, waitSignal);
          await this.#readRecord(waitSignal, 0);
        } catch (error) {
          if (signal?.aborted) throw signal.reason;
          if (timeout.signal.aborted) throw unsettled();
          throw error;
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async delete(options?: RequestOptions): Promise<SandboxRecord> {
    this.#record = await this.#cp.delete(this.id, options);
    return this.#record;
  }

  async health(options?: RequestOptions): Promise<void> {
    try {
      await this.#client.health(options);
    } catch (error) {
      // The socket that answered belongs to a VM the host no longer runs; the next call dials afresh.
      if (isSandboxGone(error)) this.#client.redial();
      throw error;
    }
  }

  exec(spec: ProcessSpec, options: ExecOptions = {}): Promise<ExecResult> {
    const processId = options.processId ?? newExecProcessId();
    const cutoff = options.timeoutMs ? Date.now() + options.timeoutMs : undefined;
    return this.#withRecheck(() => this.#client.exec(spec, { ...options, processId }), {
      replay: (error) => !(error instanceof ExecDeadlineError),
      signal: options.signal,
      // `timeoutMs` bounds the whole exec, so the state read gets what is left of it, and the
      // client's timeout once none is.
      timeoutMs: () => {
        if (cutoff === undefined) return options.timeoutMs;
        const left = cutoff - Date.now();
        return left > 0 ? left : undefined;
      },
    });
  }

  async startProcess(spec: ProcessSpec, options: StartProcessOptions = {}): Promise<Process> {
    const { processId = newProcessId(), ...request } = options;
    const { process } = await this.#withRecheck(
      () => this.#client.startProcess(processId, spec, request),
      { signal: options.signal, timeoutMs: options.timeoutMs },
    );
    return process;
  }

  getProcess(id: string, options?: AgentRequestOptions): Promise<Process> {
    return this.#withRecheck(() => this.#client.getProcess(id, options), {
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  listProcesses(options?: RequestOptions): Promise<Process[]> {
    return this.#withRecheck(() => this.#client.listProcesses(options), {
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  killProcess(id: string, options?: RequestOptions): Promise<void> {
    return this.#withRecheck(() => this.#client.killProcess(id, options), {
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  exposePort(port: number, options?: RequestOptions): Promise<PortExposure> {
    return this.#withRecheck(() => this.#client.exposePort(port, options), {
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  listPorts(options?: RequestOptions): Promise<PortExposure[]> {
    return this.#withRecheck(() => this.#client.listPorts(options), {
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  unexposePort(port: number, options?: RequestOptions): Promise<void> {
    return this.#withRecheck(() => this.#client.unexposePort(port, options), {
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  /**
   * Sends the sandbox a request this handle has no method for, re-checking the sandbox's
   * state on failure like every other call. Replayed only when `request.idempotent`.
   */
  request(request: AgentRequest, options?: AgentRequestOptions): Promise<AgentResponse> {
    return this.#withRecheck(() => this.#client.request(request, options), {
      replay: request.idempotent,
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  async *streamOutput(
    id: string,
    options: StreamOutputOptions & AgentRequestOptions = {},
  ): AsyncGenerator<OutputChunk, void, undefined> {
    let stdoutFrom = options.stdoutFrom;
    let stderrFrom = options.stderrFrom;
    let resumed = false;
    let goneReplays = 0;
    for (;;) {
      try {
        for await (const chunk of this.#client.streamOutput(id, {
          ...options,
          stdoutFrom,
          stderrFrom,
        })) {
          if (chunk.type === "stdout") stdoutFrom = chunk.offset + chunk.data.byteLength;
          if (chunk.type === "stderr") stderrFrom = chunk.offset + chunk.data.byteLength;
          yield chunk;
        }
        return;
      } catch (error) {
        if (!isRecheckCause(error)) throw error;
        if (isNoResponse(error)) {
          if (resumed || error instanceof IdleTimeoutError) throw error;
          resumed = true;
        } else if (++goneReplays > GONE_REPLAYS) {
          throw error;
        }
        await this.#recheck(error, options.signal, options.timeoutMs);
      }
    }
  }

  readFile(path: string, options?: RequestOptions): Promise<FileContent> {
    return this.#withRecheck(() => this.#client.readFile(path, options), {
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  readFileStream(path: string, options?: StreamRequestOptions): Promise<FileStream> {
    return this.#withRecheck(() => this.#client.readFileStream(path, options), {
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  writeFile(path: string, body: WriteFileBody, options?: WriteFileOptions): Promise<FileInfo> {
    return this.#withRecheck(() => this.#client.writeFile(path, body, options), {
      replay: !(body instanceof ReadableStream),
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    });
  }

  async #withRecheck<T>(
    call: () => Promise<T>,
    {
      replay = true,
      signal,
      timeoutMs,
    }: {
      replay?: boolean | ((error: RecheckCause) => boolean);
      signal?: AbortSignal;
      /** For the state read after a failed call; a function is asked when that read starts. */
      timeoutMs?: number | (() => number | undefined);
    } = {},
  ): Promise<T> {
    let transportReplayed = false;
    for (let goneReplays = 0; ;) {
      try {
        return await call();
      } catch (error) {
        if (!isRecheckCause(error)) throw error;
        if (isNoResponse(error) && transportReplayed) throw error;
        await this.#recheck(
          error,
          signal,
          typeof timeoutMs === "function" ? timeoutMs() : timeoutMs,
        );
        if (!(typeof replay === "function" ? replay(error) : replay)) throw error;
        if (isNoResponse(error)) {
          transportReplayed = true;
        } else if (++goneReplays > GONE_REPLAYS) {
          throw error;
        }
      }
    }
  }

  /**
   * Resolves when the control plane still says `running`; throws `SandboxNotRunningError`
   * otherwise. A host that answered for a sandbox it no longer runs speaks for the VM it
   * last had, so when the control plane says `running` the replay dials afresh and
   * re-resolves the hostname instead of reusing a connection to that host. A transport
   * failure is replayed once; a retired socket's answer up to `GONE_REPLAYS` times.
   */
  async #recheck(cause: RecheckCause, signal?: AbortSignal, timeoutMs?: number): Promise<void> {
    if (signal) await this.#readRecord(signal, timeoutMs);
    else await this.refresh({ timeoutMs });
    if (isInPauseResumeCycle(this.#record.state)) {
      return this.#waitThroughPauseResume(cause, signal);
    }
    if (this.#record.state !== "running") throw new SandboxNotRunningError(this.#record, { cause });
    if (cause instanceof ApiError && cause.source === "agent") this.#client.redial();
  }

  /**
   * Polls the record while a pause → resume cycle runs, then waits for the agent on the host
   * the resume landed on; the replay follows. A cycle that lands back in `pausing` before the
   * agent answers is polled again. A final poll can start at the deadline and use up to 250ms
   * more; all reads and health checks share that cutoff. A record in `paused` or a terminal
   * state, the caller's `signal` or a failed poll ends it sooner. Every exit reports to
   * `onPauseResumeWait`.
   */
  async #waitThroughPauseResume(cause: RecheckCause, signal?: AbortSignal): Promise<void> {
    const from = this.#record.state;
    const started = Date.now();
    const deadline = started + PAUSE_RESUME_TIMEOUT_MS;
    const cutoff = deadline + READY_POLL_BASE_MS;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), Math.max(0, cutoff - Date.now()));
    const waitSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
    const ended = (outcome: PauseResumeWait["outcome"]) =>
      this.#onPauseResumeWait?.({
        id: this.id,
        from,
        state: this.#record.state,
        outcome,
        waitedMs: Date.now() - started,
      });
    const fail = (outcome: PauseResumeWait["outcome"], error: unknown): never => {
      ended(outcome);
      throw error;
    };
    const timedOut = () =>
      new TimeoutError(
        `sandbox ${this.id} is ${this.#record.state}, not running: did not return to running within ${PAUSE_RESUME_TIMEOUT_MS}ms`,
        PAUSE_RESUME_TIMEOUT_MS,
        { cause },
      );
    const poll = async (): Promise<void> => {
      try {
        await this.#readRecord(waitSignal, 0);
      } catch (error) {
        if (signal?.aborted) return fail("aborted", signal.reason);
        if (timeout.signal.aborted) return fail("timeout", timedOut());
        return fail("failed", error);
      }
    };

    try {
      for (;;) {
        for (let attempt = 0; this.#record.state !== "running"; attempt++) {
          if (signal?.aborted) return fail("aborted", signal.reason);
          if (isTerminal(this.#record.state)) {
            return fail("not_running", new SandboxNotRunningError(this.#record, { cause }));
          }
          // A settled pause has no resume in flight (a resume moves the record to `resuming`),
          // so waiting would only run out the clock.
          if (!isInPauseResumeCycle(this.#record.state) || this.#record.state === "paused") {
            return fail("not_running", new SandboxNotRunningError(this.#record, { cause }));
          }
          const left = deadline - Date.now();
          if (left <= 0 || timeout.signal.aborted) return fail("timeout", timedOut());
          // The last poll lands on the deadline itself, so a record that turns `running` late
          // inside the budget is still seen.
          const delay = Math.min(left, READY_POLL_MAX_MS, READY_POLL_BASE_MS * 2 ** attempt);
          try {
            await sleep(delay, waitSignal);
          } catch (error) {
            if (signal?.aborted) return fail("aborted", signal.reason);
            return fail("timeout", timedOut());
          }
          await poll();
        }
        // The resume lands on another host as often as not; pooled connections point at the old one.
        this.#client.redial();
        try {
          waitSignal.throwIfAborted();
          await raceAbort(
            this.#waitUntilReady(cutoff - Date.now(), waitSignal, cutoff),
            waitSignal,
          );
          waitSignal.throwIfAborted();
          if (Date.now() >= cutoff) throw new SandboxError("pause-resume wait expired");
        } catch (error) {
          if (signal?.aborted) return fail("aborted", signal.reason);
          if (timeout.signal.aborted || Date.now() >= cutoff) {
            if (this.#record.state !== "running") return fail("timeout", timedOut());
            return fail("timeout", this.#unreachable(PAUSE_RESUME_TIMEOUT_MS, error));
          }
          // `running` with no healthy agent inside the budget is a transport failure, not a state one.
          return fail(isNoResponse(error) ? "timeout" : "not_running", error);
        }
        // `waitUntilReady` returns quietly for a record that was paused again mid-wait.
        if (this.#record.state === "running") break;
      }
      ended("running");
    } finally {
      clearTimeout(timer);
    }
  }

  /** A wait passes its own `timeoutMs`, so its reads are not cut at the client's timeout. */
  async #readRecord(signal: AbortSignal, timeoutMs?: number): Promise<void> {
    signal.throwIfAborted();
    const record = await raceAbort(this.#cp.get(this.id, { signal, timeoutMs }), signal);
    signal.throwIfAborted();
    this.#record = record;
  }

  async #waitUntilReady(
    timeoutMs: number,
    signal?: AbortSignal,
    cutoff = Date.now() + timeoutMs,
  ): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      try {
        await this.#client.health({
          timeoutMs: Math.min(10_000, Math.max(1, cutoff - Date.now())),
          signal,
        });
        signal?.throwIfAborted();
        return;
      } catch (error) {
        if (isAbort(error, signal)) throw error;
        if (!isNotReadyYet(error)) throw error;
        lastError = error;
        if (isSandboxGone(error)) this.#client.redial();
      }
      const unreachable = (cause: unknown) => this.#unreachable(timeoutMs, cause);
      try {
        if (signal) await this.#readRecord(signal, remainingMs(cutoff));
        else await this.refresh({ timeoutMs: remainingMs(cutoff) });
      } catch (error) {
        // The read is cut at the cutoff, so its timeout there is the wait running out.
        if (!cutAt(cutoff, error)) throw error;
        throw unreachable(lastError);
      }
      if (isTerminal(this.#record.state))
        throw new SandboxNotRunningError(this.#record, { cause: lastError });
      // Paused mid-attach: like a record that was paused to begin with, there is no agent to wait for.
      if (isPaused(this.#record.state)) return;
      const delay = Math.min(READY_POLL_MAX_MS, READY_POLL_BASE_MS * 2 ** attempt);
      if (Date.now() + delay > cutoff) throw unreachable(lastError);
      await sleep(delay, signal);
    }
  }
}

interface LifecycleWait {
  signal: AbortSignal | undefined;
  timeoutMs: number;
  cutoff: number;
}

function lifecycleWait(options: SandboxAttachOptions, request: RequestOptions): LifecycleWait {
  const timeoutMs = request.timeoutMs ?? options.timeoutMs ?? DEFAULT_LIFECYCLE_TIMEOUT_MS;
  return { signal: request.signal, timeoutMs, cutoff: cutoffAfter(timeoutMs) };
}

/** When a wait of `timeoutMs` ends; `0` is no bound. */
function cutoffAfter(timeoutMs: number): number {
  return timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
}

/** The `timeoutMs` for a request inside a wait that ends at `cutoff`. */
function remainingMs(cutoff: number): number {
  return cutoff === Infinity ? 0 : Math.max(1, cutoff - Date.now());
}

/**
 * Whether `error` is a request inside a wait being cut when the wait ends at `cutoff`. A timer
 * can fire a millisecond before `Date.now()` reaches the time it was set for.
 */
function cutAt(cutoff: number, error: unknown): boolean {
  return isNoResponse(error) && Date.now() >= cutoff - TIMER_EARLY_MS;
}

async function raceAbort<T>(read: Promise<T>, signal: AbortSignal): Promise<T> {
  let rejectAbort: ((reason: unknown) => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  const onAbort = () => rejectAbort?.(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    return await Promise.race([read, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function abortAt(
  controller: AbortController,
  at: number,
): ReturnType<typeof setTimeout> | undefined {
  if (at === Infinity) return undefined;
  return setTimeout(() => controller.abort(), Math.max(0, at - Date.now()));
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isAbort(error: unknown, signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true || (signal !== undefined && error === signal.reason);
}

function isPaused(state: string): boolean {
  return state === "paused" || state === "pausing";
}

/** A state the control plane passes through between `running` and `running` again. */
function isInPauseResumeCycle(state: string): boolean {
  return isPaused(state) || state === "resuming" || state === "starting";
}

function isTerminal(state: string): boolean {
  return state === "deleting" || state === "deleted" || state === "failed";
}

function isRecheckCause(error: unknown): error is RecheckCause {
  return isNoResponse(error) || isSandboxGone(error);
}

/**
 * DNS/TLS/connection failures while the VM boots, the agent's own 503 `unavailable`, or
 * the previous VM's retired socket still answering on the host a resume is leaving.
 */
function isNotReadyYet(error: unknown): boolean {
  return (
    isNoResponse(error) ||
    (error instanceof ApiError && error.source === "agent" && error.code === "unavailable") ||
    isSandboxGone(error)
  );
}

/**
 * `TokenSource` asks on first use, at its refresh point and after
 * `token_expired`. First use reads the shared token as it stands then, not the
 * one attach saw, unless the cache evicted it; later asks take a newer shared
 * token if another handle already replaced the one this handle holds, and mint
 * otherwise.
 */
function sharedTokenProvider(
  tokens: SandboxTokens,
  id: string,
  attached: SharedToken,
): TokenProvider {
  let held: string | undefined;
  return async (mintOptions) => {
    const next =
      held === undefined
        ? (await tokens.reuse(id, attached, mintOptions)).token
        : await tokens.refresh(id, held, mintOptions);
    held = next.token;
    return next;
  };
}
