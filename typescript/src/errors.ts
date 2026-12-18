import * as z from "zod";
import { errorCodeFromWire, sandboxStateFromWire } from "./wire-names.js";

/** Codes the sandbox's agent sends (`exec`, files, processes, ports). */
export type AgentErrorCode =
  | "unauthorized"
  | "token_expired"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "invalid_argument"
  | "timeout"
  | "unavailable"
  | "sandbox_failed"
  | "sandbox_stopped"
  | "sandbox_deleted"
  | "insufficient_storage"
  | "internal";

/** Codes the Blacksmith API sends (create, stop, resume, delete, snapshots, images). */
export type ControlPlaneErrorCode =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "invalid_argument"
  | "invalid_state"
  | "idempotency_key_reused"
  | "unknown_image"
  | "image_not_available_in_region"
  | "payment_required"
  | "concurrency_limit"
  | "quota_exceeded"
  | "rate_limited"
  | "unavailable"
  | "internal";

/** Every code known to this SDK version. A newer server can send one that is not listed, so `code` also accepts any string. */
export type ErrorCode = AgentErrorCode | ControlPlaneErrorCode | (string & {});

/** Base class for every error thrown by this SDK. */
export class BlacksmithError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/**
 * A sandbox call failed in a way no other class names. Thrown as itself only when the Blacksmith
 * API or the sandbox answered with a response this SDK version cannot read.
 */
export class SandboxError extends BlacksmithError {}

/**
 * A `timeoutMs` (the call's, or the client's) ran out before the call finished. The caller
 * stopped waiting; what it waited on may still happen: a `stop`, `resume`, `create` or image
 * build carries on, and a request that timed out may have reached the server.
 */
export class TimeoutError extends BlacksmithError {
  /** The bound that ran out. */
  readonly timeoutMs: number;

  constructor(message: string, timeoutMs: number, options?: ErrorOptions) {
    super(message, options);
    // The name runtimes give their own timeouts, so a check on `name` covers both.
    this.name = "TimeoutError";
    this.timeoutMs = timeoutMs;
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
  | { reason: "build_failed"; version: number; error: string }
  /** Another publish took the version's number before this run's build was seen to end, so its outcome is unknown. */
  | { reason: "replaced"; version: number };

/** A machine image's build failed: its build script, or turning that run into a bootable image. */
export class ImageBuildError extends BlacksmithError {
  /** The run whose output is the build log. */
  readonly runId: string;
  readonly failure: ImageBuildFailure;

  constructor(message: string, runId: string, failure: ImageBuildFailure) {
    super(message);
    this.runId = runId;
    this.failure = failure;
  }
}

export interface ApiErrorInit {
  source: "agent" | "control_plane";
  status: number;
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown> | undefined;
  requestId?: string | undefined;
  sandboxState?: string | undefined;
  retryAfterMs?: number | undefined;
}

/**
 * A server answered with an error: `{"error": {"code", "message", "details"}}`.
 * `code` is the field to branch on; `message` is human-readable and not stable.
 */
export class ApiError extends BlacksmithError {
  readonly code: ErrorCode;
  readonly status: number;
  /** Passed through as the server sent it, so its keys stay snake_case (e.g. `existing_spec`). */
  readonly details: Record<string, unknown> | undefined;
  /** Which server answered: the sandbox's agent or the Blacksmith API. For logs; the same `code` means the same thing from either. */
  readonly source: "agent" | "control_plane";
  /** The agent's request id, when it sent one. */
  readonly requestId: string | undefined;
  /** The sandbox's current state, sent with `invalid_state`, e.g. `running` or `deleted`. */
  readonly sandboxState: string | undefined;
  /** From the response's `Retry-After: <seconds>`: the Blacksmith API's 429s and the agent's 503s send one. */
  readonly retryAfterMs: number | undefined;

  constructor(init: ApiErrorInit) {
    super(init.message);
    this.code = init.code;
    this.status = init.status;
    this.details = init.details;
    this.source = init.source;
    this.requestId = init.requestId;
    this.sandboxState = init.sandboxState;
    this.retryAfterMs = init.retryAfterMs;
  }

  /** A body without the envelope (a proxy's HTML, an empty 502) gets its code from the status. */
  static fromResponse(
    source: "agent" | "control_plane",
    status: number,
    raw: string,
    headers?: Headers,
  ): ApiError {
    const retryAfter = headers?.get("Retry-After") ?? null;
    const extra = {
      requestId: headers?.get("x-request-id") ?? undefined,
      retryAfterMs:
        retryAfter !== null && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : undefined,
    };
    const envelope = parseEnvelope(raw);
    if (envelope) return new ApiError({ source, status, ...envelope, ...extra });
    const message = raw.trim() === "" ? `HTTP ${status}` : `HTTP ${status}: ${raw.slice(0, 200)}`;
    return new ApiError({
      source,
      status,
      code: codeForStatus(status),
      message,
      details: { raw_body: raw },
      ...extra,
    });
  }
}

/**
 * The network failed one request before a full HTTP response arrived: DNS failure, TLS EOF while
 * the router has no socket for the sandbox yet, ECONNRESET. The request may or may not have
 * reached the server. Never a timeout: that is `TimeoutError`.
 */
export class TransportError extends BlacksmithError {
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

const Envelope = z.object({
  error: z.object({
    code: z.string(),
    message: z.string().catch(""),
    details: z.record(z.string(), z.unknown()).optional().catch(undefined),
    status: z.string().optional().catch(undefined),
  }),
});

function parseEnvelope(
  raw: string,
): Pick<ApiErrorInit, "code" | "message" | "details" | "sandboxState"> | undefined {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const parsed = Envelope.safeParse(json);
  if (!parsed.success) return undefined;
  const { code, message, details, status } = parsed.data.error;
  return {
    code: errorCodeFromWire(code),
    message,
    details,
    sandboxState: status === undefined ? undefined : sandboxStateFromWire(status),
  };
}

function codeForStatus(status: number): ErrorCode {
  switch (status) {
    case 400:
    case 413:
    case 422:
      return "invalid_argument";
    case 401:
      return "unauthorized";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 408:
    case 504:
      return "timeout";
    case 409:
      return "conflict";
    case 429:
      return "rate_limited";
    case 502:
    case 503:
      return "unavailable";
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

/**
 * `details` of a 429 `concurrency_limit`: one of the organization's sandbox limits is used up.
 *
 * - `scope: "sandbox_vcpus"`: vCPUs of the organization's sandboxes holding a VM, across all
 *   regions. Stopped sandboxes do not count. `requested` is the refused sandbox's vCPUs.
 * - `scope: "sandboxes"`: the organization's sandboxes across all regions, stopped ones included,
 *   deleted and failed ones not. Snapshots do not count. `requested` is 1.
 * - `scope: "org_vcpus"`: the organization's vCPU budget in `region`, shared with its CI runners.
 *   The control plane cannot see CI usage, so `limit` and `inUse` are null.
 *
 * Stop or delete a sandbox (delete one for `sandboxes`: stopping does not free it), or wait
 * `retryAfterMs`; a retry loop will not help.
 */
export type ConcurrencyLimit =
  | {
      readonly scope: "sandbox_vcpus" | "sandboxes";
      readonly limit: number;
      readonly inUse: number;
      readonly requested: number;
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
  if (!(error instanceof ApiError) || error.code !== "concurrency_limit") {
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
  return { scope: d.scope, limit: d.limit, inUse: d.in_use, requested: d.requested };
}
