import * as z from "zod";

/** The agent's error codes, as it sends them. */
export type ErrorCode =
  | "unauthorized"
  | "token_expired"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "invalid_argument"
  | "timeout"
  | "unavailable"
  | "sandbox_failed"
  | "sandbox_paused"
  | "sandbox_deleted"
  | "insufficient_storage"
  | "internal";

interface ErrorBody {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

/** Base class for every error thrown by this SDK. */
export class SandboxError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** Why a machine image run, or the version published from it, did not succeed. */
export type ImageBuildFailure =
  /** The build script exited non-zero. */
  | { reason: "exit_code"; exitCode: number }
  | { reason: "timed_out" }
  /** The run's sandbox went away before the script exited. */
  | { reason: "lost" }
  | { reason: "stopped" }
  /** The run succeeded, but turning it into a bootable image failed. */
  | { reason: "build_failed"; version: number; error: string };

/** A machine image's build failed: its build script, or turning that run into a bootable image. */
export class ImageBuildError extends SandboxError {
  /** The run whose output is the build log. */
  readonly runId: string;
  readonly failure: ImageBuildFailure;

  constructor(message: string, runId: string, failure: ImageBuildFailure) {
    super(message);
    this.runId = runId;
    this.failure = failure;
  }
}

/**
 * The agent answered with an error envelope. `code` is the only field to
 * branch on; `message` is human-readable and not stable.
 */
export class SandboxApiError extends SandboxError {
  readonly code: ErrorCode;
  /** Passed through as the agent sent it, so its keys stay snake_case (e.g. `existing_spec`). */
  readonly details: Record<string, unknown> | undefined;
  readonly status: number;
  readonly requestId: string | undefined;

  constructor(status: number, body: ErrorBody, requestId?: string) {
    super(body.message);
    this.code = body.code;
    this.details = body.details;
    this.status = status;
    this.requestId = requestId;
  }

  static fromResponse(status: number, raw: string, requestId?: string): SandboxApiError {
    const envelope = parseEnvelope(raw);
    if (envelope) return new SandboxApiError(status, envelope, requestId);
    const message = raw.trim() === "" ? `HTTP ${status}` : `HTTP ${status}: ${raw.slice(0, 200)}`;
    return new SandboxApiError(
      status,
      { code: codeForStatus(status), message, details: { raw_body: raw } },
      requestId,
    );
  }
}

/**
 * The request never produced an HTTP response: DNS failure, TLS EOF while the
 * router has no socket for the sandbox yet, ECONNRESET, timeout. Callers
 * should re-check the sandbox state on the control plane before retrying.
 */
export class SandboxTransportError extends SandboxError {
  readonly method: string;
  readonly url: string;
  readonly attempts: number;

  constructor(method: string, url: string, attempts: number, cause: unknown) {
    super(`${method} ${url} failed after ${attempts} attempt(s): ${describeCause(cause)}`, {
      cause,
    });
    this.method = method;
    this.url = url;
    this.attempts = attempts;
  }
}

function parseEnvelope(raw: string): ErrorBody | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || !("error" in parsed)) return undefined;
  const inner: unknown = parsed.error;
  if (typeof inner !== "object" || inner === null) return undefined;
  if (!("code" in inner) || typeof inner.code !== "string") return undefined;
  const message = "message" in inner && typeof inner.message === "string" ? inner.message : "";
  const details =
    "details" in inner && typeof inner.details === "object" && inner.details !== null
      ? (inner.details as Record<string, unknown>)
      : undefined;
  return { code: inner.code as ErrorCode, message, details };
}

function codeForStatus(status: number): ErrorCode {
  switch (status) {
    case 400:
      return "invalid_argument";
    case 401:
      return "unauthorized";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 408:
      return "timeout";
    case 409:
      return "conflict";
    case 502:
      return "unavailable";
    case 503:
      return "unavailable";
    case 504:
      return "timeout";
    case 507:
      return "insufficient_storage";
    default:
      return "internal";
  }
}

function describeCause(cause: unknown): string {
  if (cause instanceof Error) {
    const inner = cause.cause;
    if (inner instanceof Error && inner.message !== cause.message) {
      return `${cause.message} (${inner.message})`;
    }
    return cause.message;
  }
  return String(cause);
}

/** The control plane answered with `{"error": {"code", "message", "details", "status"}}`. */
export class ControlPlaneError extends SandboxError {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;
  /** The sandbox's current status, sent with `invalid_state`, e.g. `running` or `deleted`. */
  readonly sandboxStatus: string | undefined;
  /** From a 429's `Retry-After: <seconds>`. */
  readonly retryAfterMs: number | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
    sandboxStatus?: string,
    retryAfterMs?: number,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.sandboxStatus = sandboxStatus;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * `details` of a 429 `concurrency_limit`: one of the organization's sandbox limits is used up.
 *
 * - `scope: "sandbox_vcpus"`: vCPUs of the organization's sandboxes holding a VM in `region`.
 *   Paused sandboxes do not count. `requested` is the refused sandbox's vCPUs.
 * - `scope: "sandboxes"`: the organization's sandboxes across all regions, paused ones included,
 *   deleted and failed ones not. Snapshots do not count. `requested` is 1 and `region` is where
 *   the refused sandbox would have run.
 * - `scope: "org_vcpus"`: the organization's vCPU budget in `region`, shared with its CI runners.
 *   The control plane cannot see CI usage, so `limit` and `inUse` are null.
 *
 * Pause or delete a sandbox (delete one for `sandboxes`: pausing does not free it), or wait
 * `retryAfterMs`; a retry loop will not help.
 */
export type ConcurrencyLimit =
  | {
      readonly scope: "sandbox_vcpus" | "sandboxes";
      readonly limit: number;
      readonly inUse: number;
      readonly requested: number;
      readonly region: string;
    }
  | {
      readonly scope: "org_vcpus";
      readonly limit: null;
      readonly inUse: null;
      readonly requested: number;
      readonly region: string;
    };

const concurrencyLimitDetails = z.union([
  z.object({
    scope: z.enum(["sandbox_vcpus", "sandboxes"]),
    limit: z.number(),
    in_use: z.number(),
    requested: z.number(),
    region: z.string(),
  }),
  z.object({
    scope: z.literal("org_vcpus"),
    limit: z.null(),
    in_use: z.null(),
    requested: z.number(),
    region: z.string(),
  }),
]);

/** `undefined` for any other error, and for a `concurrency_limit` whose details drifted from the contract above. */
export function concurrencyLimit(error: unknown): ConcurrencyLimit | undefined {
  if (!(error instanceof ControlPlaneError) || error.code !== "concurrency_limit") {
    return undefined;
  }
  const parsed = concurrencyLimitDetails.safeParse(error.details);
  if (!parsed.success) {
    return undefined;
  }
  const d = parsed.data;
  if (d.scope === "org_vcpus") {
    return { scope: d.scope, limit: null, inUse: null, requested: d.requested, region: d.region };
  }
  return {
    scope: d.scope,
    limit: d.limit,
    inUse: d.in_use,
    requested: d.requested,
    region: d.region,
  };
}
