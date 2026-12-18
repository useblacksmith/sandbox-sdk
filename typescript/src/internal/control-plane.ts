/**
 * Client for `/api/v1/sandboxes` on the Blacksmith API. Nothing here talks to the agent.
 */
import * as z from "zod";
import {
  ApiError,
  BlacksmithError,
  SandboxError,
  TimeoutError,
  TransportError,
} from "../errors.js";
import type {
  ImageSnapshotCreateOptions,
  ImageSnapshotListOptions,
  ImageSnapshotRecord,
  Images,
  SandboxCreateOptions,
  SandboxFailure,
  SandboxListOptions,
  SandboxRecord,
  Snapshots,
} from "../resources.js";
import { HttpMachineImages, type RequestFn } from "./machine-images.js";
import type { ListResponse } from "./pagination.js";
import type { AgentToken } from "./token.js";
import type { RequestOptions } from "../types.js";
import { USER_AGENT } from "./user-agent.js";
import { sandboxStateFromWire } from "../wire-names.js";

const SandboxFailureResponse = z
  .object({
    source: z.string(),
    code: z.string(),
    message: z.string(),
    attempts: z.number().int().nonnegative(),
    distinct_nodes: z.number().int().nonnegative(),
    occurred_at: z.string().pipe(z.coerce.date()),
  })
  .transform((failure) => ({
    source: failure.source,
    code: failure.code,
    message: failure.message,
    attempts: failure.attempts,
    distinctNodes: failure.distinct_nodes,
    occurredAt: failure.occurred_at,
  }));

const SandboxResponse = z.object({
  id: z.string(),
  status: z.string(),
  created_at: z.unknown().optional(),
  hostname: z.string().optional().catch(undefined),
  hostnames: z.array(z.string()).optional().catch(undefined),
  workload: z.string().optional().catch(undefined),
  tenant: z.string().optional().catch(undefined),
  image: z.string().optional().catch(undefined),
  base_image: z.string().optional().catch(undefined),
  image_version: z.string().optional().catch(undefined),
  labels: z.array(z.string()).catch(() => []),
  last_error: z.string().optional().catch(undefined),
  vcpu: z.number().optional().catch(undefined),
  idle_timeout_seconds: z.number().optional().catch(undefined),
  idle_delete_timeout_seconds: z.number().optional().catch(undefined),
  ttl_expires_at: z.unknown().optional(),
  last_activity_at: z.unknown().optional(),
  status_changed_at: z.unknown().optional(),
});

const WireDate = z.string().pipe(z.coerce.date());

const ImageSnapshotResponse = z.object({
  id: z.string(),
  sandbox_id: z.string(),
  status: z.string(),
  region: z.string(),
  arch: z.string(),
  size_bytes: z.number().optional().catch(undefined),
  expires_at: WireDate,
  last_error: z.string().optional().catch(undefined),
  status_changed_at: WireDate,
  created_at: WireDate,
});

export interface CreatedSandboxRecord extends SandboxRecord {
  /** The first agent token, so no mint round-trip is needed. */
  token?: MintedToken;
  /** The Idempotency-Key matched an earlier create. */
  replayed?: boolean;
}

export interface MintedToken extends AgentToken {
  hostname: string;
}

/** `Snapshots` with `list` as the one request it makes; `Blacksmith` pages over it. */
export interface ControlPlaneSnapshots extends Omit<Snapshots, "list"> {
  list(
    options?: ImageSnapshotListOptions,
    requestOptions?: RequestOptions,
  ): Promise<ListResponse<ImageSnapshotRecord>>;
}

export interface SandboxControlPlane {
  create(
    options: SandboxCreateOptions,
    requestOptions?: RequestOptions,
  ): Promise<CreatedSandboxRecord>;
  get(id: string, requestOptions?: RequestOptions): Promise<SandboxRecord>;
  list(
    options?: SandboxListOptions,
    requestOptions?: RequestOptions,
  ): Promise<ListResponse<SandboxRecord>>;
  stop(id: string, requestOptions?: RequestOptions): Promise<SandboxRecord>;
  resume(id: string, requestOptions?: RequestOptions): Promise<SandboxRecord>;
  delete(id: string, requestOptions?: RequestOptions): Promise<SandboxRecord>;
  mintToken(id: string, requestOptions?: RequestOptions): Promise<MintedToken>;
  /** `/api/v1/images/…`: things a sandbox can boot from. */
  readonly images: { readonly snapshots: ControlPlaneSnapshots };
}

const TerminalFailureDetails = z.object({
  sandbox_id: z.string(),
  last_error: z.string().nullable(),
});

export function terminalFailureRecord(error: unknown): SandboxRecord | undefined {
  if (
    !(error instanceof ApiError && error.source === "control_plane") ||
    error.status !== 409 ||
    error.code !== "invalid_state" ||
    error.sandboxState !== "failed"
  ) {
    return undefined;
  }
  const parsed = TerminalFailureDetails.safeParse(error.details);
  if (!parsed.success) return undefined;
  return {
    id: parsed.data.sandbox_id,
    state: "failed",
    createdAt: new Date(NaN),
    labels: [],
    lastError:
      parsed.data.last_error === null ? error.message : parseSandboxFailure(parsed.data.last_error),
  };
}

export interface HttpControlPlaneClientOptions {
  /** Org API key; sent only to the control plane, never to an agent. */
  apiKey: string;
  /** Blacksmith API origin. Default `https://api.blacksmith.sh`. */
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

const DEFAULT_BASE_URL = "https://api.blacksmith.sh";
const DEFAULT_TIMEOUT_MS = 30_000;

export class HttpControlPlaneClient implements SandboxControlPlane {
  readonly baseUrl: string;
  readonly images: { readonly snapshots: ControlPlaneSnapshots };
  /** `/api/v1/machines`: images built from a script, which sandboxes boot as `bmi/<name>`. */
  readonly machineImages: Images;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;

  constructor(options: HttpControlPlaneClientOptions) {
    if (!options.apiKey) throw new TypeError("apiKey is required");
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    const fetchImpl = options.fetch ?? globalThis.fetch;
    // Called with no receiver: a browser's fetch throws "Illegal invocation" when `this` is not the window.
    this.fetchImpl = (input, init) => fetchImpl(input, init);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.images = { snapshots: new HttpImageSnapshots((m, p, j, o) => this.request(m, p, j, o)) };
    this.machineImages = new HttpMachineImages(
      (m, p, j, o, h) => this.request(m, p, j, o, h),
      this.timeoutMs,
    );
  }

  async create(
    options: SandboxCreateOptions,
    requestOptions?: RequestOptions,
  ): Promise<CreatedSandboxRecord> {
    const headers: Record<string, string> = {};
    if (options.idempotencyKey !== undefined) headers["Idempotency-Key"] = options.idempotencyKey;
    const { body, response } = await this.send(
      "POST",
      "/api/v1/sandboxes",
      toCreateBody(options),
      headers,
      requestOptions,
    );
    const record: CreatedSandboxRecord = toRecord(body);
    if (body.token !== undefined) record.token = toMintedToken(asObject(body.token));
    record.replayed = response.headers.get("Idempotent-Replayed") === "true";
    return record;
  }

  async get(id: string, requestOptions?: RequestOptions): Promise<SandboxRecord> {
    const path = `/api/v1/sandboxes/${encodeURIComponent(id)}`;
    return toRecord(await this.request("GET", path, undefined, requestOptions));
  }

  async list(
    options: SandboxListOptions = {},
    requestOptions?: RequestOptions,
  ): Promise<ListResponse<SandboxRecord>> {
    const query = new URLSearchParams();
    if (options.state !== undefined) query.set("status", options.state);
    if (options.label !== undefined) query.set("label", options.label);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.cursor !== undefined) query.set("cursor", options.cursor);
    const search = query.size === 0 ? "" : `?${query}`;
    const body = await this.request("GET", `/api/v1/sandboxes${search}`, undefined, requestOptions);
    return toPage(body, listItems(body, "sandboxes").map(toRecord));
  }

  async stop(id: string, requestOptions?: RequestOptions): Promise<SandboxRecord> {
    const path = `/api/v1/sandboxes/${encodeURIComponent(id)}/stop`;
    return toRecord(await this.request("POST", path, undefined, requestOptions));
  }

  async resume(id: string, requestOptions?: RequestOptions): Promise<SandboxRecord> {
    const path = `/api/v1/sandboxes/${encodeURIComponent(id)}/resume`;
    return toRecord(await this.request("POST", path, undefined, requestOptions));
  }

  async delete(id: string, requestOptions?: RequestOptions): Promise<SandboxRecord> {
    const path = `/api/v1/sandboxes/${encodeURIComponent(id)}`;
    return toRecord(await this.request("DELETE", path, undefined, requestOptions));
  }

  async mintToken(id: string, requestOptions?: RequestOptions): Promise<MintedToken> {
    const path = `/api/v1/sandboxes/${encodeURIComponent(id)}/tokens`;
    return toMintedToken(await this.request("POST", path, {}, requestOptions));
  }

  private async request(
    method: "GET" | "POST" | "DELETE",
    path: string,
    json?: Record<string, unknown>,
    options?: RequestOptions,
    headers: Record<string, string> = {},
  ): Promise<Record<string, unknown>> {
    return (await this.send(method, path, json, headers, options)).body;
  }

  private async send(
    method: "GET" | "POST" | "DELETE",
    path: string,
    json?: Record<string, unknown>,
    extraHeaders: Record<string, string> = {},
    options: RequestOptions = {},
  ): Promise<{ body: Record<string, unknown>; response: Response }> {
    const { signal } = options;
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
    signal?.throwIfAborted();
    const url = this.baseUrl + path;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: "application/json",
      "User-Agent": USER_AGENT,
      ...extraHeaders,
    };
    if (json !== undefined) headers["Content-Type"] = "application/json";

    let response: Response;
    let text: string;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body: json === undefined ? undefined : JSON.stringify(json),
        signal: signal && timeout ? AbortSignal.any([signal, timeout]) : (signal ?? timeout),
      });
      text = await response.text();
    } catch (error) {
      signal?.throwIfAborted();
      if (timeout?.aborted) {
        throw new TimeoutError(
          `${method} ${url} failed after 1 attempt(s): request timed out after ${timeoutMs}ms`,
          timeoutMs,
          { cause: error },
        );
      }
      throw new TransportError(method, url, 1, error);
    }
    if (!response.ok) {
      throw ApiError.fromResponse("control_plane", response.status, text, response.headers);
    }
    const body = text.trim() === "" ? {} : asObject(JSON.parse(text));
    return { body, response };
  }
}

class HttpImageSnapshots implements ControlPlaneSnapshots {
  constructor(private readonly request: RequestFn) {}

  async create(
    options: ImageSnapshotCreateOptions,
    requestOptions?: RequestOptions,
  ): Promise<ImageSnapshotRecord> {
    if (!options.sandboxId) throw new TypeError("sandboxId is required");
    const body: Record<string, unknown> = { sandbox: options.sandboxId };
    if (options.ttlSeconds !== undefined) body.ttl_seconds = options.ttlSeconds;
    return toImageSnapshot(
      await this.request("POST", "/api/v1/images/snapshots", body, requestOptions),
    );
  }

  async get(id: string, requestOptions?: RequestOptions): Promise<ImageSnapshotRecord> {
    const path = `/api/v1/images/snapshots/${encodeURIComponent(id)}`;
    return toImageSnapshot(await this.request("GET", path, undefined, requestOptions));
  }

  async list(
    options: ImageSnapshotListOptions = {},
    requestOptions?: RequestOptions,
  ): Promise<ListResponse<ImageSnapshotRecord>> {
    const query = new URLSearchParams();
    if (options.state !== undefined) query.set("status", options.state);
    if (options.sandboxId !== undefined) query.set("sandbox", options.sandboxId);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.cursor !== undefined) query.set("cursor", options.cursor);
    const search = query.size === 0 ? "" : `?${query}`;
    const body = await this.request(
      "GET",
      `/api/v1/images/snapshots${search}`,
      undefined,
      requestOptions,
    );
    return toPage(body, listItems(body, "snapshots").map(toImageSnapshot));
  }

  async delete(id: string, requestOptions?: RequestOptions): Promise<ImageSnapshotRecord> {
    const path = `/api/v1/images/snapshots/${encodeURIComponent(id)}`;
    return toImageSnapshot(await this.request("DELETE", path, undefined, requestOptions));
  }
}

function toImageSnapshot(raw: Record<string, unknown>): ImageSnapshotRecord {
  const parsed = ImageSnapshotResponse.safeParse(raw);
  if (!parsed.success) {
    throw new BlacksmithError("control plane image snapshot response is missing required fields", {
      cause: parsed.error,
    });
  }
  const data = parsed.data;
  const record: ImageSnapshotRecord = {
    id: data.id,
    sandboxId: data.sandbox_id,
    state: data.status,
    region: data.region,
    arch: data.arch,
    expiresAt: data.expires_at,
    createdAt: data.created_at,
    stateChangedAt: data.status_changed_at,
  };
  if (data.size_bytes !== undefined) record.sizeBytes = data.size_bytes;
  if (data.last_error !== undefined) record.lastError = data.last_error;
  return record;
}

/** The API's rules for `workload` and `tenant`, checked here so a bad value fails before the request. */
const MAX_ATTRIBUTE_LENGTH = 1024;
const WORKLOAD_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const TENANT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function checkAttribute(name: string, value: string, pattern: RegExp, letters: string): void {
  if (value.length > MAX_ATTRIBUTE_LENGTH) {
    throw new TypeError(`${name} is longer than ${MAX_ATTRIBUTE_LENGTH} characters`);
  }
  if (!pattern.test(value)) {
    throw new TypeError(
      `${name} must be ${letters}, digits, ".", "_" and "-", starting with a letter or digit`,
    );
  }
}

function toCreateBody(options: SandboxCreateOptions): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (options.image === undefined) throw new TypeError("image is required");
  body.image = options.image;
  if (!options.workload) throw new TypeError("workload is required");
  checkAttribute("workload", options.workload, WORKLOAD_PATTERN, "lowercase letters");
  body.workload = options.workload;
  if (options.tenant !== undefined) {
    checkAttribute("tenant", options.tenant, TENANT_PATTERN, "letters");
    body.tenant = options.tenant;
  }
  if (options.vcpu !== undefined) body.vcpu = options.vcpu;
  if (options.env !== undefined) body.env = options.env;
  if (options.labels !== undefined) body.labels = options.labels;
  if (options.idleTimeoutSeconds !== undefined)
    body.idle_timeout_seconds = options.idleTimeoutSeconds;
  if (options.idleDeleteTimeoutSeconds !== undefined)
    body.idle_delete_timeout_seconds = options.idleDeleteTimeoutSeconds;
  if (options.ttlSeconds !== undefined) body.ttl_seconds = options.ttlSeconds;
  return body;
}

function toRecord(raw: Record<string, unknown>): SandboxRecord {
  const parsed = SandboxResponse.safeParse(raw);
  if (!parsed.success) {
    throw new SandboxError("invalid control plane sandbox response", { cause: parsed.error });
  }
  const data = parsed.data;
  const record: SandboxRecord = {
    id: data.id,
    state: sandboxStateFromWire(data.status),
    createdAt: parseDate(data.created_at) ?? new Date(NaN),
    labels: data.labels,
  };
  if (data.hostname !== undefined) record.hostname = data.hostname;
  if (data.workload !== undefined) record.workload = data.workload;
  if (data.tenant !== undefined) record.tenant = data.tenant;
  if (data.image !== undefined) record.image = data.image;
  else if (data.base_image !== undefined) record.image = data.base_image;
  if (data.image_version !== undefined) record.imageVersion = data.image_version;
  if (data.hostnames !== undefined) record.hostnames = data.hostnames;
  if (data.last_error !== undefined) record.lastError = parseSandboxFailure(data.last_error);
  if (data.vcpu !== undefined) record.vcpu = data.vcpu;
  if (data.idle_timeout_seconds !== undefined)
    record.idleTimeoutSeconds = data.idle_timeout_seconds;
  if (data.idle_delete_timeout_seconds !== undefined)
    record.idleDeleteTimeoutSeconds = data.idle_delete_timeout_seconds;
  const expiresAt = parseDate(data.ttl_expires_at);
  if (expiresAt !== undefined) record.expiresAt = expiresAt;
  const lastActivityAt = parseDate(data.last_activity_at);
  if (lastActivityAt !== undefined) record.lastActivityAt = lastActivityAt;
  const stateChangedAt = parseDate(data.status_changed_at);
  if (stateChangedAt !== undefined) record.stateChangedAt = stateChangedAt;
  return record;
}

function parseSandboxFailure(raw: string): string | SandboxFailure {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return raw;
  }
  const parsed = SandboxFailureResponse.safeParse(decoded);
  return parsed.success ? parsed.data : raw;
}

function toMintedToken(raw: Record<string, unknown>): MintedToken {
  const token = raw.token;
  const expiresAt = parseDate(raw.expires_at);
  const hostname = raw.hostname;
  if (typeof token !== "string" || !expiresAt || typeof hostname !== "string") {
    throw new SandboxError("control plane token response is missing token, expires_at or hostname");
  }
  return { token, expiresAt, hostname };
}

const ListPaging = z.object({ next_cursor: z.string().nullish() });

function toPage<T>(body: Record<string, unknown>, items: T[]): ListResponse<T> {
  const parsed = ListPaging.safeParse(body);
  if (!parsed.success) {
    throw new BlacksmithError("control plane list response has a malformed next_cursor", {
      cause: parsed.error,
    });
  }
  const page: ListResponse<T> = { items };
  if (typeof parsed.data.next_cursor === "string") page.nextCursor = parsed.data.next_cursor;
  return page;
}

const ListItems = z.array(z.record(z.string(), z.unknown()));

function listItems(body: Record<string, unknown>, key: string): Record<string, unknown>[] {
  const parsed = ListItems.safeParse(body[key]);
  if (!parsed.success) {
    throw new BlacksmithError(`control plane list response has no ${key}[]`, {
      cause: parsed.error,
    });
  }
  return parsed.data;
}

function asObject(value: unknown): Record<string, unknown> {
  const parsed = z.record(z.string(), z.unknown()).safeParse(value);
  if (!parsed.success) {
    throw new BlacksmithError("control plane response is not a JSON object", {
      cause: parsed.error,
    });
  }
  return parsed.data;
}

function parseDate(value: unknown): Date | undefined {
  if (typeof value !== "string") return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}
