import type { OutputChunk } from "./types.js";

export type SandboxState =
  | "queued"
  | "starting"
  | "running"
  | "pausing"
  | "paused"
  | "resuming"
  | "deleting"
  | "deleted"
  | "failed";

export interface SandboxFailure {
  source: string;
  code: string;
  message: string;
  attempts: number;
  distinctNodes: number;
  occurredAt: Date;
}

export interface SandboxRecord {
  id: string;
  /** Backend `status`; unknown values pass through untouched. */
  state: SandboxState | (string & {});
  /** Canonical hostname, the one `token.hostname` is minted for. */
  hostname?: string;
  /** Every hostname that reaches the sandbox, canonical first. */
  hostnames?: string[];
  createdAt: Date;
  lastError?: string | SandboxFailure;
  /** Absent on sandboxes created before the field existed. */
  workload?: string;
  tenant?: string;
  /** What the sandbox booted from: a catalog image reference, a `bmi/<name>[:<version>]` or a `snap-…` id. */
  image?: string;
  /** The labels the sandbox was created with; empty when it has none. */
  labels: string[];
  vcpu?: number;
  /** Seconds without activity before the sandbox is paused; absent when it never is. */
  idleTimeoutSeconds?: number;
  /** Seconds paused before the sandbox is deleted; absent when it never is. */
  idleDeleteTimeoutSeconds?: number;
  /** When the sandbox's `ttlSeconds` deletes it; absent when it has no TTL. */
  expiresAt?: Date;
  lastActivityAt?: Date;
  /** When the sandbox entered its current `state`. */
  stateChangedAt?: Date;
}

export type SandboxCreateOptions = SandboxCreateSettings & {
  /**
   * A catalog image reference (`ubuntu24`, `ubuntu24:canary`), a Blacksmith
   * Machine's image (`bmi/web-ci` for its latest ready version,
   * `bmi/web-ci:3` for version 3, `bmi/web-ci:stable` for the image
   * tagged `stable`) or a sandbox image snapshot id (`snap-…`).
   */
  image: string;
};

export interface SandboxCreateSettings {
  /**
   * The kind of work this sandbox does, such as `agent-session`, `test-runner` or `pr-review`.
   * Blacksmith reports usage per workload, so a clear, stable name lets you see what each kind
   * of work costs. Keep the set small and reuse values: a name used by one sandbox tells you
   * nothing.
   *
   * Lowercase letters, digits, `.`, `_` and `-`, starting with a letter or digit; at most 1024
   * characters. `create` throws a `TypeError` for anything else.
   *
   * Accepted: `test-runner`, `pr_review`, `e2e.v2`, `2fa-check`.
   * Rejected:
   *   - `Test-Runner`: uppercase
   *   - `test runner`: space, including a leading or trailing one
   *   - `test/runner`, `test:runner`, `tests@v2`: any other punctuation
   *   - `-test-runner`, `.hidden`, `_private`: starts with `-`, `.` or `_`
   *   - `e2e-tësts`: a letter outside a-z
   *   - an empty string
   */
  workload: string;
  /**
   * Whose work this is, when you run sandboxes on behalf of your own customers or teams, such
   * as `acme`. Use a stable id or name, and always send it in the same form. Leave it out when
   * every sandbox is your own.
   *
   * Letters, digits, `.`, `_` and `-`, starting with a letter or digit; at most 1024 characters.
   * Case matters: `Acme` and `acme` are two tenants. `create` throws a `TypeError` for anything
   * else.
   *
   * Accepted: `acme`, `Acme-Corp`, `acme.com`, `cus_Nf3x9`, `42`,
   * `550e8400-e29b-41d4-a716-446655440000`.
   * Rejected:
   *   - `Acme Corp`: space
   *   - `jane@acme.com`, `org:123`, `acme/eu`, `https://acme.com`: any other punctuation
   *   - `-acme`: starts with `-`, `.` or `_`
   *   - `Zoë`: a letter outside A-Z and a-z
   *   - an empty string; leave `tenant` out instead
   */
  tenant?: string;
  /** 1, 2, 4 or 8; default 2. Memory is 2 GB per vCPU. */
  vcpu?: number;
  env?: Record<string, string>;
  labels?: string[];
  /**
   * Pause the sandbox after this long with no request to it and no process output. `resume()`
   * brings it back. 60 to 90000 (25 hours, after which a running sandbox is paused whether or
   * not it is idle). Default: no idle pause.
   */
  idleTimeoutSeconds?: number;
  /**
   * Delete the sandbox this long after creation, whatever its state; activity and resume do
   * not extend it. Default: it is never deleted on its own.
   */
  ttlSeconds?: number;
  /**
   * Delete the sandbox once it is paused or failed and has been inactive for this long. Off by
   * default.
   */
  idleDeleteTimeoutSeconds?: number;
  /** Sent as `Idempotency-Key`; a replayed create returns the existing record. */
  idempotencyKey?: string;
}

/** One page of a list, newest first. Iterating it yields its records, then those of every later page. */
export interface Page<T> extends AsyncIterable<T> {
  readonly items: T[];
  /** Where the next page starts, to pass as `cursor` from another process; absent on the last page. */
  readonly nextCursor?: string;
  hasNextPage(): boolean;
  /** Requests the page after this one. Throws on the last page. */
  getNextPage(): Promise<Page<T>>;
}

/**
 * A list call. `for await` yields every record, requesting each later page when the loop reaches
 * it; `await` gives the first page. Both read the same first request.
 */
export interface PagePromise<T> extends Promise<Page<T>>, AsyncIterable<T> {}

export interface SandboxListOptions {
  state?: SandboxState | (string & {});
  label?: string;
  /** Records per page; the backend defaults to 50 and refuses more than 200. */
  limit?: number;
  /** Start after a page read earlier: its `nextCursor`, with the same filters. */
  cursor?: string;
}

export type ImageSnapshotState = "creating" | "ready" | "deleting" | "deleted" | "failed";

/** A paused sandbox's boot disk, named so new sandboxes can be created from it. */
export interface ImageSnapshotRecord {
  /** `snap-…`; pass it as `image` to `create` a sandbox from it. */
  id: string;
  /** The sandbox whose boot disk this is. */
  sandboxId: string;
  /** Backend `status`; unknown values pass through untouched. */
  state: ImageSnapshotState | (string & {});
  /** Sandboxes created from the snapshot boot in this region. */
  region: string;
  arch: string;
  sizeBytes?: number;
  /** After this the snapshot can no longer be used to create sandboxes. */
  expiresAt: Date;
  lastError?: string;
  createdAt: Date;
  /** The backend response as received. */
  raw: Record<string, unknown>;
}

export interface ImageSnapshotCreateOptions {
  /** The source sandbox; it must be `paused` and not itself created from a snapshot. */
  sandbox: string;
  /** How long the snapshot stays usable. The backend default and cap apply. */
  ttlSeconds?: number;
}

export interface ImageSnapshotListOptions {
  state?: ImageSnapshotState | (string & {});
  /** Only snapshots of this sandbox. */
  sandbox?: string;
  /** Records per page; the backend defaults to 50 and refuses more than 200. */
  limit?: number;
  /** Start after a page read earlier: its `nextCursor`, with the same filters. */
  cursor?: string;
}

export interface Snapshots {
  create(options: ImageSnapshotCreateOptions): Promise<ImageSnapshotRecord>;
  get(id: string): Promise<ImageSnapshotRecord>;
  list(options?: ImageSnapshotListOptions): PagePromise<ImageSnapshotRecord>;
  delete(id: string): Promise<ImageSnapshotRecord>;
}

export type ImageBuildState = "queued" | "building" | "copying" | "ready" | "failed";

/** A machine image, as `blacksmith image list` shows it: a recipe and the versions published from it. */
export interface ImageRecord {
  id: string;
  name: string;
  base: string;
  architecture: string;
  buildScript: string;
  /** The newest version whose image is ready; absent before the first. */
  version?: number;
  /** `bmi/<name>:<version>`, to pass as `image` to `sandboxes.create`; absent before the first version is ready. */
  ref?: string;
  /** The newest version's build, which may be newer than `version`; absent before the first publish. */
  state?: ImageBuildState;
  /** Why the newest version's build failed. */
  error?: string;
  /** The backend response as received. */
  raw: Record<string, unknown>;
}

/** What `run` builds: the fields of a `.blacksmith/images/<name>.yml` file. */
export interface ImageRecipe {
  /**
   * Lowercase letters and digits in words joined by single hyphens, at most 32 characters,
   * e.g. `web-ci`. A new name creates the image.
   */
  name: string;
  /** CI jobs cannot run on a `-slim` base, which has no GitHub Actions runner; it serves sandboxes and [code]smith sessions. */
  base: "ubuntu-24.04" | "ubuntu-26.04" | "ubuntu-24.04-slim" | "ubuntu-26.04-slim";
  architecture: "amd64" | "arm64";
  /** Runs on the base under `bash -e -o pipefail`. */
  buildScript: string;
  /** Environment for the build script only; the image does not keep it. */
  variables?: Record<string, string>;
  /**
   * Like `variables`, but stored encrypted and masked in the output. An empty value uses the
   * one saved on the image.
   */
  secrets?: Record<string, string>;
}

/** A run of a recipe's build script, in its own sandbox. */
export interface ImageRun {
  readonly id: string;
  readonly imageId: string;
  /** The image's name. */
  readonly image: string;
  /**
   * Resolves once the script exits 0. Any other end (a non-zero exit, a timeout, a stop, a lost
   * sandbox) throws `ImageBuildError`, whose `failure` says which.
   */
  wait(options?: ImageWaitOptions): Promise<ImageRunResult>;
  /** The run's output from its start, as `sandbox.streamOutput` yields a process's, ending with its `exit` chunk. */
  output(options?: ImageWaitOptions): AsyncIterable<OutputChunk>;
}

export interface ImageRunResult {
  id: string;
  imageId: string;
  image: string;
  status: "succeeded";
}

/** A published version that sandboxes can boot. */
export interface ImageVersion {
  version: number;
  /** `bmi/<name>:<version>`, to pass as `image` to `sandboxes.create`. */
  ref: string;
}

export interface ImageWaitOptions {
  /** Stops waiting; the run or build carries on. */
  signal?: AbortSignal;
}

/** `blacksmith image` in code: `run` a recipe, then `publish` the run that succeeded. */
export interface Images {
  /**
   * Starts the recipe's build script in a fresh sandbox, creating the image the first time. The
   * image's versions stay as they are.
   */
  run(recipe: ImageRecipe, options?: ImageWaitOptions): Promise<ImageRun>;
  /**
   * Waits for the run, publishes it as its image's next version without running the script
   * again, and resolves once sandboxes can boot it. A run that did not succeed, or a version
   * that fails to build, throws `ImageBuildError`.
   */
  publish(runId: string, options?: ImageWaitOptions): Promise<ImageVersion>;
  /** By id or name; a missing image is a `ControlPlaneError` with status 404. */
  get(idOrName: string): Promise<ImageRecord>;
  list(): Promise<ImageRecord[]>;
  /** Deletes the image and its versions, stopping a build in progress. */
  delete(idOrName: string): Promise<void>;
}
