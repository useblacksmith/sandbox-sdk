import type { ImageRunOptions, OutputChunk, RequestOptions } from "./types.js";

export type SandboxState =
  | "queued"
  | "starting"
  | "running"
  | "stopping"
  | "stopped"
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
  /** The API's `status`; unknown values pass through untouched. */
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
  /** What the sandbox booted from: a catalog image name, a machine image's `bmi/<name>` or a `snap-…` id. */
  image?: string;
  /** The one version of `image` the sandbox booted, by its registry name; absent when it booted from a `snap-…` id. */
  imageVersion?: string;
  /** The labels the sandbox was created with; empty when it has none. */
  labels: string[];
  vcpu?: number;
  /** Seconds without activity before the sandbox is stopped; absent when it never is. */
  idleTimeoutSeconds?: number;
  /** Seconds stopped before the sandbox is deleted; absent when it never is. */
  idleDeleteTimeoutSeconds?: number;
  /** When the sandbox's `ttlSeconds` deletes it; absent when it has no TTL. */
  expiresAt?: Date;
  lastActivityAt?: Date;
  /** When the sandbox entered its current `state`. */
  stateChangedAt?: Date;
}

export interface SandboxCreateOptions {
  /**
   * A catalog image name (`ubuntu24`: the version its `stable` tag points
   * at), a machine image (`bmi/web-ci`, or what `images.publish` returns:
   * the version its `stable` tag points at, or its latest ready version when
   * it has none) or a sandbox image snapshot id (`snap-…`). A version, tag or
   * digest suffix on either name is rejected.
   */
  image: string;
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
   * Stop the sandbox after this long with no request to it and no process output. `resume()`
   * brings it back. 60 to 90000 (25 hours, after which a running sandbox is stopped whether or
   * not it is idle). Default: no idle stop.
   */
  idleTimeoutSeconds?: number;
  /**
   * Delete the sandbox this long after creation, whatever its state; activity and resume do
   * not extend it. Default: it is never deleted on its own.
   */
  ttlSeconds?: number;
  /**
   * Delete the sandbox once it is stopped or failed and has been inactive for this long. Off by
   * default.
   */
  idleDeleteTimeoutSeconds?: number;
  /**
   * Sent as `Idempotency-Key`; a replayed create returns the existing record. Generate it
   * before the first attempt and reuse it on every retry, so a create that was cancelled or
   * timed out after the API accepted it does not leave a second sandbox running.
   */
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
  /** Records per page; the API defaults to 50 and refuses more than 200. */
  limit?: number;
  /** Start after a page read earlier: its `nextCursor`, with the same filters. */
  cursor?: string;
}

export type ImageSnapshotState = "creating" | "ready" | "deleting" | "deleted" | "failed";

/** A stopped sandbox's boot disk, named so new sandboxes can be created from it. */
export interface ImageSnapshotRecord {
  /** `snap-…`; pass it as `image` to `create` a sandbox from it. */
  id: string;
  /** The sandbox whose boot disk this is. */
  sandboxId: string;
  /** The API's `status`; unknown values pass through untouched. */
  state: ImageSnapshotState | (string & {});
  /** Sandboxes created from the snapshot boot in this region. */
  region: string;
  arch: string;
  sizeBytes?: number;
  /** After this the snapshot can no longer be used to create sandboxes. */
  expiresAt: Date;
  lastError?: string;
  createdAt: Date;
  /** When the snapshot entered its current `state`. */
  stateChangedAt: Date;
}

export interface ImageSnapshotCreateOptions {
  /** The source sandbox; it must be `stopped` and not itself created from a snapshot. */
  sandboxId: string;
  /** How long the snapshot stays usable. The API's default and cap apply. */
  ttlSeconds?: number;
}

export interface ImageSnapshotListOptions {
  state?: ImageSnapshotState | (string & {});
  /** Only snapshots of this sandbox. */
  sandboxId?: string;
  /** Records per page; the API defaults to 50 and refuses more than 200. */
  limit?: number;
  /** Start after a page read earlier: its `nextCursor`, with the same filters. */
  cursor?: string;
}

export interface Snapshots {
  create(
    options: ImageSnapshotCreateOptions,
    requestOptions?: RequestOptions,
  ): Promise<ImageSnapshotRecord>;
  get(id: string, requestOptions?: RequestOptions): Promise<ImageSnapshotRecord>;
  /** `requestOptions` apply to each page's request. */
  list(
    options?: ImageSnapshotListOptions,
    requestOptions?: RequestOptions,
  ): PagePromise<ImageSnapshotRecord>;
  delete(id: string, requestOptions?: RequestOptions): Promise<ImageSnapshotRecord>;
}

/** A machine image, as `blacksmith image list` shows it: a recipe and the versions published from it. */
export interface ImageRecord {
  id: string;
  name: string;
  base: string;
  arch: string;
  buildScript: string;
  /** The newest version whose image is ready; absent before the first. */
  version?: number;
  /** What to pass as `image` to `sandboxes.create`, which boots the newest ready version; absent before the first is ready. */
  ref?: string;
  createdAt: Date;
  updatedAt: Date;
  /** When `version` became ready; absent before the first. */
  lastPublishedAt?: Date;
}

/** What `run` builds: the fields of a `.blacksmith/images/<name>.yml` file, whose `architecture` is `arch` here. */
export interface ImageRecipe {
  /**
   * Lowercase letters and digits in words joined by single hyphens, at most 32 characters,
   * e.g. `web-ci`. A new name creates the image.
   */
  name: string;
  /** CI jobs cannot run on a `-slim` base, which has no GitHub Actions runner; it serves sandboxes and [code]smith sessions. */
  base: "ubuntu-24.04" | "ubuntu-26.04" | "ubuntu-24.04-slim" | "ubuntu-26.04-slim";
  arch: "amd64" | "arm64";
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
   *
   * Given a `timeoutMs`, the whole call stops waiting then and throws `TimeoutError`
   * while the run or build carries on, as it does at `signal`. Without one, or with `0`, the call
   * waits as long as the run or build takes and only its requests are bounded: each by the
   * client's `timeoutMs`, and the one that boots the run's or build's sandbox by 120s or the
   * client's `timeoutMs` if that is longer.
   */
  wait(requestOptions?: RequestOptions): Promise<ImageRunResult>;
  /**
   * The run's output from its start, as `sandbox.streamOutput` yields a process's, ending with
   * its `exit` chunk. `signal` and `timeoutMs` are as on `wait`.
   */
  output(requestOptions?: RequestOptions): AsyncIterable<OutputChunk>;
}

export interface ImageRunResult {
  id: string;
  imageId: string;
  image: string;
}

/** `blacksmith image` in code: `run` a recipe, then `publish` the run that succeeded. */
export interface Images {
  /**
   * Starts the recipe's build script in a fresh sandbox, creating the image the first time. The
   * image's versions stay as they are. `signal` and `timeoutMs` are as on `ImageRun.wait`. A
   * call cancelled or timed out before the API answers may still have started a run: pass one
   * `idempotencyKey` on the first attempt and every retry to get that run back.
   */
  run(recipe: ImageRecipe, requestOptions?: ImageRunOptions): Promise<ImageRun>;
  /**
   * Waits for the run, publishes it as its image's next version without running the script
   * again, and resolves, once sandboxes can boot it, with what to pass as `image` to
   * `sandboxes.create`, which boots the image's newest ready version. A run that did not succeed, or a version that fails to build, throws
   * `ImageBuildError`. `signal` and `timeoutMs` are as on `ImageRun.wait`. Publishing a run that
   * is already published waits on the version that publish created, so call it again after a
   * timeout to keep waiting.
   */
  publish(runId: string, requestOptions?: RequestOptions): Promise<string>;
  /** By id or name; a missing image is an `ApiError` with code `not_found`. */
  get(idOrName: string, requestOptions?: RequestOptions): Promise<ImageRecord>;
  list(requestOptions?: RequestOptions): Promise<ImageRecord[]>;
  /** Deletes the image and its versions, stopping a build in progress. */
  delete(idOrName: string, requestOptions?: RequestOptions): Promise<void>;
}
