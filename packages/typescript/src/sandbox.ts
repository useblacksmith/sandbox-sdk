import { SandboxError } from "./errors.js";
import type { SandboxFailure, SandboxRecord } from "./resources.js";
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
} from "./types.js";

/** The control plane reports the sandbox is not `running`, so the agent is unreachable by design. */
export class SandboxNotRunningError extends SandboxError {
  readonly id: string;
  readonly state: string;
  readonly lastError: string | SandboxFailure | undefined;
  readonly code: string | undefined;

  constructor(record: SandboxRecord, options?: ErrorOptions) {
    const failure = record.lastError;
    const reason = typeof failure === "string" ? failure : failure?.message;
    const stateMessage = `sandbox ${record.id} is ${record.state}, not running`;
    super(reason === undefined ? stateMessage : `${stateMessage}: ${reason}`, options);
    this.id = record.id;
    this.state = record.state;
    this.lastError = failure;
    this.code = typeof failure === "string" ? undefined : failure?.code;
  }
}

/**
 * One sandbox: lifecycle calls go to the Blacksmith API, everything else to the sandbox
 * itself. A call to the sandbox that gets no response re-checks the sandbox's
 * state: one that is not `running` raises `SandboxNotRunningError`; a running one gets the
 * call retried once.
 */
export interface Sandbox {
  readonly id: string;
  /** Last state seen from the Blacksmith API; `refresh()` updates it. */
  readonly state: SandboxRecord["state"];
  readonly lastError: SandboxRecord["lastError"];

  refresh(requestOptions?: RequestOptions): Promise<SandboxRecord>;
  /**
   * Resolves once the sandbox is `paused`, its boot disk kept. `timeoutMs` bounds the whole
   * wait (default: the client's `timeoutMs`, 30s without one; `0` waits without a bound). Throws `TimeoutError` when the sandbox is
   * not `paused` within it, and `SandboxError` when it leaves the pause for another state.
   * The last state read starts at `timeoutMs`, so the call settles up to one request after
   * it, and a `paused` that read reports resolves the call. `signal` stops the wait; a pause
   * already requested carries on.
   */
  pause(requestOptions?: RequestOptions): Promise<SandboxRecord>;
  /**
   * Resolves once the sandbox is `running` and answers `GET /health`, so the next call to it
   * does not wait. `timeoutMs` bounds the whole wait (default: the client's `timeoutMs`, 30s without one; `0` waits without a bound).
   * Throws `TimeoutError` when the sandbox is not `running` and answering within it, and
   * `SandboxNotRunningError` when it leaves the resume for another state.
   * The last state read starts at `timeoutMs`, as for `pause()`. `signal` stops the wait; a
   * resume already requested carries on.
   */
  resume(requestOptions?: RequestOptions): Promise<SandboxRecord>;
  /**
   * Asks for the pause and resolves once the Blacksmith API accepts it, usually with the
   * record still `pausing`. `pause()` is this plus the wait for `paused`.
   */
  requestPause(requestOptions?: RequestOptions): Promise<SandboxRecord>;
  /**
   * Asks for the resume and resolves once the Blacksmith API accepts it, usually with the
   * record still `resuming`. `resume()` is this plus the wait for a `running` sandbox that
   * answers.
   */
  requestResume(requestOptions?: RequestOptions): Promise<SandboxRecord>;
  delete(requestOptions?: RequestOptions): Promise<SandboxRecord>;
  /**
   * Asks the sandbox whether it is healthy, without re-checking its state: the caller
   * decides what a failure means. The request itself is retried like any other call to
   * the sandbox, so some failures (a dropped connection, a `sandbox_paused` answer from
   * an old host) are retried before they are thrown.
   */
  health(requestOptions?: RequestOptions): Promise<void>;

  /**
   * Replay-safe: the process id is fixed before the first attempt and the process
   * stays in place after a transport failure, so the replay finds it and the
   * command runs once. The call's own deadline is final. To retry a failed `exec`
   * yourself without running the command twice, pass the same `processId` each time.
   */
  exec(spec: ProcessSpec, options?: ExecOptions): Promise<ExecResult>;
  /**
   * Starts a long-lived process and returns it; `Process.id` is what `streamOutput`,
   * `getProcess` and `killProcess` take, and `listProcesses` finds it again. Replay-safe
   * like `exec`: the command starts once however often the request is retried.
   */
  startProcess(spec: ProcessSpec, options?: StartProcessOptions): Promise<Process>;
  getProcess(id: string, requestOptions?: RequestOptions): Promise<Process>;
  listProcesses(requestOptions?: RequestOptions): Promise<Process[]>;
  killProcess(id: string, requestOptions?: RequestOptions): Promise<void>;
  /**
   * Yields output chunks as the process emits them. With `follow`, the stream stays open
   * until the `exit` chunk. A transport failure mid-stream re-checks the sandbox's state
   * and, if it is still running, resumes once from the last delivered offsets.
   */
  streamOutput(
    id: string,
    options?: StreamOutputOptions,
  ): AsyncGenerator<OutputChunk, void, undefined>;

  exposePort(port: number, requestOptions?: RequestOptions): Promise<PortExposure>;
  listPorts(requestOptions?: RequestOptions): Promise<PortExposure[]>;
  unexposePort(port: number, requestOptions?: RequestOptions): Promise<void>;

  readFile(path: string, requestOptions?: RequestOptions): Promise<FileContent>;
  readFileStream(path: string, options?: StreamRequestOptions): Promise<FileStream>;
  /** A `ReadableStream` body is consumed by the first attempt, so it is never replayed. */
  writeFile(path: string, body: WriteFileBody, options?: WriteFileOptions): Promise<FileInfo>;
}
