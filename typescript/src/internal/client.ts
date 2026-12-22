import { ApiError, BlacksmithError, TimeoutError, TransportError } from "../errors.js";
import { isSandboxGone } from "./errors.js";
import { parseNdjson } from "./ndjson.js";
import { TokenSource, TokenWaitTimeoutError, type TokenProvider } from "./token.js";
import { USER_AGENT } from "./user-agent.js";
import {
  decodeFileInfo,
  decodePortExposure,
  decodePortExposureList,
  decodeProcess,
  decodeProcessList,
  toOutputChunk,
  toProcessSpec,
} from "./wire.js";
import type {
  ExecOptions,
  ExecResult,
  FileContent,
  FileInfo,
  FileMetadata,
  FileStream,
  OutputChunk,
  OutputExitChunk,
  PortExposure,
  Process,
  ProcessSpec,
  RequestOptions,
  StreamOutputOptions,
  StreamRequestOptions,
  WriteFileBody,
  WriteFileOptions,
} from "../types.js";

export interface SandboxClientOptions {
  /** Full agent base URL, e.g. `https://sbx-abc.sandboxes.example.com/v1`. */
  baseUrl: string;
  /** Mints a fresh JWT; called at ~80% of the previous token's lifetime and after `token_expired`. */
  tokenProvider: TokenProvider;
  fetch?: typeof globalThis.fetch;
  /**
   * Per-request timeout in ms; for streams it only covers time-to-headers and
   * for `exec` it is added on top of the process deadline. Default 30s.
   */
  timeoutMs?: number;
}

type Method = "GET" | "POST" | "PUT" | "DELETE";

/** Extra headers for one request to the agent. */
export interface AgentRequestOptions extends RequestOptions {
  headers?: Record<string, string>;
}

export interface AgentRequest {
  method: Method;
  /** Under the agent base URL, e.g. `/processes`. */
  path: string;
  /** Sent as JSON. */
  body?: unknown;
  /** Safe to re-send after a transport failure. */
  idempotent: boolean;
}

export interface AgentResponse {
  status: number;
  body: Uint8Array;
}

interface StartedProcess {
  process: Process;
  /** `false` when the agent answered 200: a process with this id and spec already existed. */
  created: boolean;
}

interface Operation {
  method: Method;
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: string | Uint8Array | ReadableStream<Uint8Array>;
  contentType?: string;
  /** Safe to re-send after a transport failure. */
  idempotent: boolean;
  /**
   * Return the response as soon as headers arrive; the caller consumes the
   * body. The runtime's socket idle timeout is disabled (`timeout: false`, a
   * Bun extension Node ignores) so a quiet stream is only cut by `idleTimeoutMs`.
   */
  stream?: StreamRequestOptions;
  options?: AgentRequestOptions;
}

const DEFAULT_TIMEOUT_MS = 30_000;
/** The agent's deployment default for an omitted `timeout_seconds` on `/exec`. */
const EXEC_DEFAULT_TIMEOUT_SECONDS = 300;
/** `ProcessSpec.timeout_seconds` maximum; `/exec` reads anything above it as `0`. */
const PROCESS_MAX_TIMEOUT_SECONDS = 31_622_400;
/** Bound on the `DELETE` that reclaims an exec process, independent of the call's deadline. */
const EXEC_CLEANUP_TIMEOUT_MS = 5_000;
/** An output stream cut after being open this long was working: the cut is not a failed attempt. */
const QUIET_STREAM_MS = 60_000;
/** Total attempts for an idempotent request that fails at the transport level. */
const MAX_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 200;
const RETRY_MAX_DELAY_MS = 2_000;

export class SandboxClient {
  readonly baseUrl: string;
  private readonly tokens: TokenSource;
  private redialNext = false;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;

  constructor(options: SandboxClientOptions) {
    this.baseUrl = resolveBaseUrl(options.baseUrl);
    this.tokens = new TokenSource({ tokenProvider: options.tokenProvider });
    const fetchImpl = options.fetch ?? globalThis.fetch;
    // Called with no receiver: a browser's fetch throws "Illegal invocation" when `this` is not the window.
    this.fetchImpl = (input, init) => fetchImpl(input, init);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async health(options?: RequestOptions): Promise<void> {
    await this.send({
      method: "GET",
      path: "/health",
      idempotent: true,
      options,
    });
  }

  /**
   * Runs a command to completion and returns what `POST /exec` would. Built on
   * the process primitive so every leg survives a transport failure without
   * running the command twice: the process id is fixed for the call (a replayed
   * `PUT /processes/{id}` folds into the first start), output is read with
   * `follow` and resumed from the last offsets, and the process is deleted once
   * the call has its answer. When the caller fixed `options.processId` and the
   * call fails with a `TransportError`, the process is left in place, so
   * a replay under the same id finds it instead of starting the command again
   * (the agent reclaims it with the sandbox); such a replay reports
   * `durationMs` from the agent's timestamps. A generated id is never
   * replayed, so that process is always deleted, even when the start's outcome
   * is unknown; only a start the agent rejected leaves nothing to delete. An
   * omitted `timeoutSeconds`
   * means 300s, as for `/exec`. Unless `options.timeoutMs` is
   * set, the whole call is bounded by `timeoutSeconds` plus the client's
   * `timeoutMs`; `timeoutSeconds: 0` leaves it unbounded. With `options.timeoutMs`
   * set, that alone bounds the call and each request in it. The deadline or the
   * caller's `signal` kills the process; that `DELETE` has its own short bound.
   */
  async exec(spec: ProcessSpec, options: ExecOptions = {}): Promise<ExecResult> {
    const { processId, ...rest } = options;
    const id = processId ?? newExecProcessId();
    const timeoutSeconds = execTimeoutSeconds(spec.timeoutSeconds);
    const deadline = new RequestTimeout(
      rest.timeoutMs ?? execTimeoutMs(timeoutSeconds, this.timeoutMs),
      rest.signal,
    );
    if (deadline.signal.aborted) {
      deadline.clear();
      throw deadline.signal.reason;
    }
    // A `timeoutMs` passed to the call replaces the client's on each request too, and bounds
    // a token request this call starts.
    const request: RequestOptions = { ...rest, signal: deadline.signal };
    const called = Date.now();
    let cleanup = true;
    try {
      let start: StartedProcess;
      try {
        start = await this.startProcess(id, { ...spec, timeoutSeconds }, request);
      } catch (error) {
        // Rejected outright (409: someone else's process), so nothing of ours is running.
        if (error instanceof ApiError && error.source === "agent") cleanup = false;
        throw error;
      }
      const output = await this.collectOutput(id, request);
      if (output.exit.state === "lost") {
        throw new ApiError({
          source: "agent",
          status: 503,
          code: "unavailable",
          message: "lost track of the process before it exited",
        });
      }
      return {
        exitCode: output.exit.exitCode,
        signal: output.exit.signal,
        stdout: new TextDecoder().decode(output.stdout),
        stderr: new TextDecoder().decode(output.stderr),
        truncated: output.truncated,
        timedOut: output.exit.timedOut,
        durationMs: start.created ? Date.now() - called : attachedDurationMs(start.process, called),
      };
    } catch (error) {
      if (deadline.signal.aborted && !isAbort(error, rest.signal)) {
        throw new ExecDeadlineError(id, deadline.timeoutMs);
      }
      // The process may still be running: the connection dropped, or the host that
      // answered no longer runs the sandbox at all. A replay under the same id
      // attaches to it instead of starting it again.
      if ((isNoResponse(error) || isSandboxGone(error)) && processId !== undefined) {
        cleanup = false;
      }
      throw error;
    } finally {
      deadline.clear();
      if (cleanup) await this.reclaimExecProcess(id);
    }
  }

  /** Best-effort `DELETE` with one bound across every retry, on its own signal. */
  private async reclaimExecProcess(id: string): Promise<void> {
    const bound = new RequestTimeout(EXEC_CLEANUP_TIMEOUT_MS, undefined);
    try {
      await this.killProcess(id, { signal: bound.signal, timeoutMs: EXEC_CLEANUP_TIMEOUT_MS });
    } catch {
      // the agent reclaims the process with the sandbox if this never lands
    } finally {
      bound.clear();
    }
  }

  async startProcess(
    id: string,
    spec: ProcessSpec,
    options?: RequestOptions,
  ): Promise<StartedProcess> {
    const { response, body } = await this.send({
      method: "PUT",
      path: `/processes/${encodeURIComponent(id)}`,
      body: JSON.stringify(toProcessSpec(spec)),
      contentType: "application/json",
      idempotent: true,
      options,
    });
    return { process: decodeProcess(body), created: response.status === 201 };
  }

  getProcess(id: string, options?: AgentRequestOptions): Promise<Process> {
    return this.json(decodeProcess, {
      method: "GET",
      path: `/processes/${encodeURIComponent(id)}`,
      idempotent: true,
      options,
    });
  }

  listProcesses(options?: RequestOptions): Promise<Process[]> {
    return this.json(decodeProcessList, {
      method: "GET",
      path: "/processes",
      idempotent: true,
      options,
    });
  }

  /**
   * Kills the process if running and forgets it and its output. A replay
   * after a transport failure that finds the process gone counts as success.
   */
  async killProcess(id: string, options?: RequestOptions): Promise<void> {
    await this.send({
      method: "DELETE",
      path: `/processes/${encodeURIComponent(id)}`,
      idempotent: true,
      options,
    });
  }

  /** Follows a process to its `exit`, resuming by offset after a mid-stream transport failure. */
  private async collectOutput(
    id: string,
    request: RequestOptions,
  ): Promise<{
    stdout: Uint8Array;
    stderr: Uint8Array;
    truncated: boolean;
    exit: OutputExitChunk;
  }> {
    const parts = { stdout: [] as Uint8Array[], stderr: [] as Uint8Array[] };
    const from = { stdout: 0, stderr: 0 };
    let truncated = false;
    for (let attempt = 1; ; attempt++) {
      let openedAt: number | undefined;
      try {
        for await (const chunk of this.followOutput(
          id,
          { ...request, follow: true, stdoutFrom: from.stdout, stderrFrom: from.stderr },
          () => {
            openedAt = Date.now();
          },
        )) {
          if (chunk.type === "exit") {
            return {
              stdout: concat(parts.stdout),
              stderr: concat(parts.stderr),
              truncated,
              exit: chunk,
            };
          }
          if (chunk.type === "gap") {
            truncated = true;
            from[chunk.stream] = chunk.to;
          } else {
            parts[chunk.type].push(chunk.data);
            from[chunk.type] = chunk.offset + chunk.data.byteLength;
          }
        }
        throw new TransportError(
          "GET",
          this.url(`/processes/${encodeURIComponent(id)}/output`),
          attempt,
          new Error("output stream ended before the exit event"),
        );
      } catch (error) {
        if (!isNoResponse(error) || request.signal?.aborted) throw error;
        // Runtimes cut a response that stays silent (Node after 300s), and a command can be
        // silent for longer. A stream that stayed open was working, so its cut is resumed
        // without using up an attempt; the exec deadline bounds the call.
        const held = openedAt !== undefined && Date.now() - openedAt >= QUIET_STREAM_MS;
        if (held) attempt = 0;
        else if (attempt >= MAX_ATTEMPTS) throw error;
        await sleep(backoffDelay(Math.max(attempt, 1)), request.signal);
      }
    }
  }

  /**
   * Yields output chunks as the agent emits them. With `follow`, the stream
   * stays open until the `exit` chunk. A transport failure mid-stream throws
   * `TransportError`; resume from the last seen offsets.
   */
  streamOutput(
    id: string,
    options: StreamOutputOptions & AgentRequestOptions = {},
  ): AsyncGenerator<OutputChunk> {
    return this.followOutput(id, options, noop);
  }

  /** `onOpen` runs once the agent has answered and before the first chunk is read. */
  private async *followOutput(
    id: string,
    options: StreamOutputOptions & AgentRequestOptions,
    onOpen: () => void,
  ): AsyncGenerator<OutputChunk> {
    const { stream, stdoutFrom, stderrFrom, follow, idleTimeoutMs, ...request } = options;
    const { response, release, idle } = await this.send({
      method: "GET",
      path: `/processes/${encodeURIComponent(id)}/output`,
      query: { stream, stdout_from: stdoutFrom, stderr_from: stderrFrom, follow },
      idempotent: true,
      stream: { idleTimeoutMs },
      options: request,
    });
    onOpen();
    try {
      if (!response.body) return;
      for await (const event of parseNdjson(watched(response.body, idle))) {
        yield toOutputChunk(event);
      }
    } catch (error) {
      if (isAbort(error, request.signal)) throw error;
      throw streamFailure(response.url, error);
    } finally {
      release();
    }
  }

  async readFile(path: string, options?: RequestOptions): Promise<FileContent> {
    const { response, body } = await this.send({
      method: "GET",
      path: "/fs/file",
      query: { path },
      idempotent: true,
      options,
    });
    return { ...fileMetadata(path, response), data: body };
  }

  /**
   * Like `readFile` but hands back the body stream; `timeoutMs` covers headers
   * only and `idleTimeoutMs` the gaps between body chunks. A transport failure
   * mid-body surfaces as `TransportError`.
   */
  async readFileStream(path: string, options: StreamRequestOptions = {}): Promise<FileStream> {
    const { idleTimeoutMs, ...request } = options;
    const { response, release, idle } = await this.send({
      method: "GET",
      path: "/fs/file",
      query: { path },
      idempotent: true,
      stream: { idleTimeoutMs },
      options: request,
    });
    if (!response.body) {
      release();
      return {
        ...fileMetadata(path, response),
        stream: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
      };
    }
    return {
      ...fileMetadata(path, response),
      stream: transportBody(watched(response.body, idle), release, {
        url: response.url,
        signal: request.signal,
      }),
    };
  }

  /**
   * Creates or atomically replaces a file. Retried on transport failure only
   * when the whole body is in memory; a `ReadableStream` body is sent once.
   */
  writeFile(path: string, body: WriteFileBody, options: WriteFileOptions = {}): Promise<FileInfo> {
    const { mode, mkdirParents, ...request } = options;
    const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
    return this.json(decodeFileInfo, {
      method: "PUT",
      path: "/fs/file",
      query: { path, mode: formatMode(mode), mkdir_parents: mkdirParents },
      body: bytes,
      contentType: "application/octet-stream",
      idempotent: !(bytes instanceof ReadableStream),
      options: request,
    });
  }

  /**
   * Gives a guest TCP port a public `https://port-<port>-<rand>-<sandbox_id>.<domain>`
   * hostname that proxies to it. Idempotent: the first call returns 201, later
   * calls 200 with the same `hostname`, so it is safe to replay. Nothing checks
   * that the port is listening; the hostname answers 502 until it does. Traffic
   * on the hostname is unauthenticated: `rand` is the only secret.
   */
  async exposePort(port: number, options?: RequestOptions): Promise<PortExposure> {
    return this.json(decodePortExposure, {
      method: "PUT",
      path: `/ports/${portSegment(port)}`,
      idempotent: true,
      options,
    });
  }

  /** Exposed ports, ordered by port. */
  listPorts(options?: RequestOptions): Promise<PortExposure[]> {
    return this.json(decodePortExposureList, {
      method: "GET",
      path: "/ports",
      idempotent: true,
      options,
    });
  }

  /**
   * Unbinds the port's hostname; connections already proxied finish. A replay
   * after a transport failure that finds the port gone counts as success.
   */
  async unexposePort(port: number, options?: RequestOptions): Promise<void> {
    await this.send({
      method: "DELETE",
      path: `/ports/${portSegment(port)}`,
      idempotent: true,
      options,
    });
  }

  /**
   * Sends a request this client has no method for, with its token, retries and redial.
   * `idempotent` says whether it may be re-sent after a transport failure.
   */
  async request(request: AgentRequest, options?: AgentRequestOptions): Promise<AgentResponse> {
    const { response, body } = await this.send({
      method: request.method,
      path: request.path,
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
      contentType: request.body === undefined ? undefined : "application/json",
      idempotent: request.idempotent,
      options,
    });
    return { status: response.status, body };
  }

  /**
   * Makes the next request dial a fresh connection instead of reusing a pooled
   * one. Call it when the control plane says the sandbox moved (a resume lands
   * on another host) so the request re-resolves the hostname.
   */
  redial(): void {
    this.redialNext = true;
  }

  private async json<T>(decode: (body: Uint8Array) => T, op: Operation): Promise<T> {
    const { body } = await this.send(op);
    return decode(body);
  }

  /**
   * For `stream` operations the body is empty, `idle` runs the idle timer only
   * while a body read is outstanding, and `release` must be called once the
   * caller is done with `response.body`; otherwise both are no-ops.
   */
  private async send(
    op: Operation,
  ): Promise<{ response: Response; body: Uint8Array; release: () => void; idle: IdleWatch }> {
    const url = this.url(op.path, op.query);
    const signal = op.options?.signal;
    const timeoutMs = op.options?.timeoutMs ?? this.timeoutMs;
    const maxAttempts = op.idempotent ? MAX_ATTEMPTS : 1;
    let refreshed = false;
    let replayed = false;
    let reconnected = this.redialNext;
    this.redialNext = false;

    for (let attempt = 1; ; attempt++) {
      signal?.throwIfAborted();
      let token: string;
      try {
        token = await this.tokens.get({
          signal,
          timeoutMs,
          // A short call must not cut the refresh other calls are waiting on.
          refreshTimeoutMs: longerTimeout(timeoutMs, this.timeoutMs),
        });
      } catch (error) {
        if (!(error instanceof TokenWaitTimeoutError)) throw error;
        throw new TimeoutError(
          `${op.method} ${url} failed after ${attempt} attempt(s): no token within ${timeoutMs}ms`,
          timeoutMs,
          { cause: error },
        );
      }
      const timeout = new RequestTimeout(timeoutMs, signal);
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: op.method,
          headers: buildHeaders(op, token),
          body: op.body,
          signal: timeout.signal,
          // Bun's fetch bypasses its shared socket pool for this reconnect.
          ...(reconnected ? { keepalive: false } : {}),
          ...(op.body instanceof ReadableStream ? { duplex: "half" } : {}),
          ...(op.stream ? { timeout: false } : {}),
        } as RequestInit);
      } catch (error) {
        timeout.clear();
        if (isAbort(error, signal)) throw error;
        if (attempt < maxAttempts) {
          await sleep(backoffDelay(attempt), signal);
          replayed = true;
          continue;
        }
        throw timeout.expired
          ? requestTimedOut(op.method, url, attempt, timeoutMs, error)
          : new TransportError(op.method, url, attempt, error);
      }

      if (response.ok && op.stream) {
        timeout.watchIdle(op.stream.idleTimeoutMs ?? 0);
        return { response, body: new Uint8Array(), release: () => timeout.clear(), idle: timeout };
      }

      let body: Uint8Array;
      try {
        body = new Uint8Array(await response.arrayBuffer());
      } catch (error) {
        if (isAbort(error, signal)) throw error;
        if (attempt < maxAttempts) {
          await sleep(backoffDelay(attempt), signal);
          replayed = true;
          continue;
        }
        throw timeout.expired
          ? requestTimedOut(op.method, url, attempt, timeoutMs, error)
          : new TransportError(op.method, url, attempt, error);
      } finally {
        timeout.clear();
      }
      if (response.ok) return { response, body, release: noop, idle: noIdleWatch };

      const apiError = ApiError.fromResponse(
        "agent",
        response.status,
        new TextDecoder().decode(body),
        response.headers,
      );
      const canReplay = !(op.body instanceof ReadableStream);
      // The old host rejects a relocated sandbox before dispatching the request:
      // 404 from a router with no socket for it, 409 `sandbox_stopped` from the
      // socket the agent keeps serving after a stop, which a resume elsewhere
      // leaves behind. The redial re-resolves the hostname.
      if (isStaleHost(apiError)) {
        if (!reconnected && canReplay) {
          reconnected = true;
          continue;
        }
        throw apiError;
      }
      // The lost response to a DELETE was its success; the replay finds nothing left.
      if (op.method === "DELETE" && replayed && apiError.code === "not_found") {
        return { response, body, release: noop, idle: noIdleWatch };
      }
      if (apiError.code === "token_expired" && !refreshed && canReplay) {
        this.tokens.invalidate(token);
        refreshed = true;
        continue;
      }
      throw apiError;
    }
  }

  private url(path: string, query?: Operation["query"]): string {
    const url = new URL(this.baseUrl + path);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url.toString();
  }
}

function isStaleHost(error: ApiError): boolean {
  if (error.code === "sandbox_stopped") return true;
  return (
    error.status === 404 &&
    error.code === "not_found" &&
    error.message === "sandbox not found on this host"
  );
}

function resolveBaseUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  const pathname = url.pathname.replace(/\/+$/, "");
  url.pathname = pathname === "" ? "/v1" : pathname;
  url.search = "";
  url.hash = "";
  return url.toString();
}

function buildHeaders(op: Operation, token: string): Headers {
  const headers = new Headers({
    accept: "application/json",
    authorization: `Bearer ${token}`,
    "user-agent": USER_AGENT,
  });
  if (op.contentType !== undefined) headers.set("content-type", op.contentType);
  for (const [name, value] of Object.entries(op.options?.headers ?? {})) headers.set(name, value);
  headers.set("x-request-id", crypto.randomUUID());
  return headers;
}

function fileMetadata(path: string, response: Response): FileMetadata {
  const size = response.headers.get("x-file-size");
  const lastModified = response.headers.get("last-modified");
  const parsedDate = lastModified === null ? Number.NaN : Date.parse(lastModified);
  return {
    path,
    mode: response.headers.get("x-file-mode") ?? undefined,
    size: size === null ? undefined : Number(size),
    lastModified: Number.isNaN(parsedDate) ? undefined : new Date(parsedDate),
    requestId: response.headers.get("x-request-id") ?? undefined,
  };
}

function portSegment(port: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(`port must be an integer in 1..65535, got ${port}`);
  }
  return String(port);
}

function formatMode(mode: string | number | undefined): string | undefined {
  if (mode === undefined) return undefined;
  return typeof mode === "number" ? `0${mode.toString(8).padStart(3, "0")}` : mode;
}

/** The longer of two timeouts, where `0` is no timeout. */
function longerTimeout(a: number, b: number): number {
  return a <= 0 || b <= 0 ? 0 : Math.max(a, b);
}

function execTimeoutMs(timeoutSeconds: number, graceMs: number): number {
  return timeoutSeconds === 0 ? 0 : timeoutSeconds * 1000 + graceMs;
}

/**
 * Duration of a process this call attached to rather than started: its own
 * start-to-finish when the agent already saw it exit, otherwise from its start
 * until now. Unparsable timestamps fall back to this call's own clock.
 */
function attachedDurationMs(process: Process, called: number): number {
  const started = (process.startedAt ?? process.createdAt).getTime();
  if (Number.isNaN(started)) return Date.now() - called;
  const finished = process.finishedAt?.getTime() ?? Number.NaN;
  return (Number.isNaN(finished) ? Date.now() : finished) - started;
}

function execTimeoutSeconds(requested: number | undefined): number {
  if (requested === undefined) return EXEC_DEFAULT_TIMEOUT_SECONDS;
  return requested > PROCESS_MAX_TIMEOUT_SECONDS ? 0 : requested;
}

export function newProcessId(): string {
  return `proc-${crypto.randomUUID()}`;
}

export function newExecProcessId(): string {
  return `exec-${crypto.randomUUID()}`;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function noop(): void {}

/** Idle timer bracketed around each network read, so a slow consumer never counts as idle. */
interface IdleWatch {
  waiting(): void;
  received(): void;
}

const noIdleWatch: IdleWatch = { waiting: noop, received: noop };

/** Forwards `source`, running the idle timer only while a read from it is outstanding. */
function watched(source: ReadableStream<Uint8Array>, idle: IdleWatch): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        idle.waiting();
        try {
          const { value, done } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        } finally {
          idle.received();
        }
      },
      cancel: (reason) => reader.cancel(reason),
    },
    // no prefetch: pull only runs while the consumer has a read pending
    { highWaterMark: 0 },
  );
}

/**
 * Forwards `source`, calls `release` once it ends, errors or is cancelled, and
 * throws non-abort read failures as `TransportError`, or `TimeoutError` for an idle stream.
 */
function transportBody(
  source: ReadableStream<Uint8Array>,
  release: () => void,
  request: { url: string; signal: AbortSignal | undefined },
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        next = await reader.read();
      } catch (error) {
        release();
        if (isAbort(error, request.signal)) throw error;
        throw streamFailure(request.url, error);
      }
      if (next.done) {
        release();
        controller.close();
      } else {
        controller.enqueue(next.value);
      }
    },
    async cancel(reason) {
      release();
      await reader.cancel(reason);
    },
  });
}

/**
 * A read of an open stream failed. The caller's `idleTimeoutMs` and a malformed event keep
 * their own class; anything else is the network.
 */
function streamFailure(url: string, error: unknown): BlacksmithError {
  return error instanceof BlacksmithError ? error : new TransportError("GET", url, 1, error);
}

function requestTimedOut(
  method: string,
  url: string,
  attempts: number,
  timeoutMs: number,
  cause: unknown,
): TimeoutError {
  return new TimeoutError(
    `${method} ${url} failed after ${attempts} attempt(s): request timed out after ${timeoutMs}ms`,
    timeoutMs,
    { cause },
  );
}

/** The request got no full HTTP response: the network failed it, or its `timeoutMs` ran out. */
export function isNoResponse(error: unknown): error is TransportError | TimeoutError {
  return error instanceof TransportError || error instanceof TimeoutError;
}

function backoffDelay(attempt: number): number {
  const exponential = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
  return Math.round(exponential * (0.5 + Math.random() * 0.5));
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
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

/**
 * Aborts a fetch after `timeoutMs`, when the caller's signal fires, or once
 * `watchIdle` is on and a `waiting()` read stays unanswered for `idleMs`.
 */
class RequestTimeout implements IdleWatch {
  readonly signal: AbortSignal;
  private readonly controller = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private idleMs = 0;
  private readonly upstream: AbortSignal | undefined;
  readonly timeoutMs: number;
  /** Whether this timeout, and not the caller's signal or an idle stream, ended the request. */
  expired = false;

  constructor(timeoutMs: number, upstream: AbortSignal | undefined) {
    this.timeoutMs = timeoutMs;
    this.signal = this.controller.signal;
    this.upstream = upstream;
    if (upstream?.aborted) {
      this.controller.abort(upstream.reason);
      return;
    }
    upstream?.addEventListener("abort", this.onUpstreamAbort, { once: true });
    if (timeoutMs > 0) {
      this.timer = setTimeout(() => {
        this.expired = true;
        this.controller.abort(
          new TimeoutError(`request timed out after ${timeoutMs}ms`, timeoutMs),
        );
      }, timeoutMs);
    }
  }

  clear(): void {
    this.clearTimer();
    this.upstream?.removeEventListener("abort", this.onUpstreamAbort);
  }

  /** Drops the deadline in favour of a per-read idle timer; `0` means none. */
  watchIdle(idleMs: number): void {
    this.clearTimer();
    this.idleMs = idleMs;
  }

  waiting(): void {
    if (this.idleMs <= 0) return;
    this.clearTimer();
    this.timer = setTimeout(
      () => this.controller.abort(new IdleTimeoutError(this.idleMs)),
      this.idleMs,
    );
  }

  received(): void {
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
  }

  private readonly onUpstreamAbort = (): void => {
    this.controller.abort(this.upstream?.reason);
  };
}

/** The caller's `idleTimeoutMs` elapsed; a deliberate bound, not a flaky link. */
export class IdleTimeoutError extends TimeoutError {
  constructor(idleMs: number) {
    super(`stream idle for ${idleMs}ms`, idleMs);
  }
}

/** The whole `exec` ran out of time and its process was killed, so a replay would start it again. */
export class ExecDeadlineError extends TimeoutError {
  constructor(processId: string, timeoutMs: number) {
    super(`exec ${processId} did not finish within ${timeoutMs}ms`, timeoutMs);
  }
}
