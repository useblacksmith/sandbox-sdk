import { HttpControlPlaneClient } from "./internal/control-plane.js";
import { PagePromise } from "./internal/pagination.js";
import type {
  Images,
  PagePromise as PagePromiseOf,
  SandboxCreateOptions,
  SandboxListOptions,
  SandboxRecord,
  Snapshots,
} from "./resources.js";
import { Sandbox as SandboxHandle, type SandboxAttachOptions } from "./internal/sandbox.js";
import type { Sandbox } from "./sandbox.js";
import type { RequestOptions } from "./types.js";

// Runtimes without a Node-style `process` have no environment to read, so the key is passed in.
function environmentApiKey(): string | undefined {
  const runtime: { process?: { env?: Record<string, string | undefined> } } = globalThis;
  return runtime.process?.env?.BLACKSMITH_API_KEY;
}

export interface BlacksmithOptions {
  /**
   * Org API key. Default `process.env.BLACKSMITH_API_KEY`; required on a runtime with no
   * `process`. Sent only to the Blacksmith API, never to a sandbox.
   */
  apiKey?: string;
  /** Blacksmith API origin. Default `https://api.blacksmith.sh`. */
  baseUrl?: string;
  /**
   * Sends every request, to the Blacksmith API and to sandboxes: for a proxy, tracing,
   * custom TLS or a test. Default: the runtime's fetch.
   */
  fetch?: typeof globalThis.fetch;
  /**
   * Timeout (ms) for every call that does not pass its own `timeoutMs`: per request, and
   * for `create`, `connect`, `pause` and `resume` the whole call. Default 30s; `0` disables
   * it. Under 10s logs a warning.
   */
  timeoutMs?: number;
}

/** Below this a client `timeoutMs` cuts off pauses, whose p99 is 14s, and slow creates. */
const MIN_SAFE_TIMEOUT_MS = 10_000;

/**
 * The entry point to Blacksmith sandboxes: holds the API key and hands out `Sandbox` handles.
 * Reuse one instance: sandboxes reached through it share their short-lived agent tokens.
 *
 * ```ts
 * const bs = new Blacksmith();
 * const sandbox = await bs.sandboxes.create({ image: "ubuntu24", workload: "ci-repro" });
 *
 * const run = await bs.images.run({
 *   name: "web-ci",
 *   base: "ubuntu-24.04",
 *   arch: "amd64",
 *   buildScript: "sudo apt-get install -y jq",
 * });
 * await run.wait();
 * const image = await bs.images.publish(run.id);
 * await bs.sandboxes.create({ image, workload: "ci-repro" });
 * ```
 */
export class Blacksmith {
  readonly baseUrl: string;
  readonly sandboxes: {
    /**
     * Creates a sandbox and resolves once its agent answers. `timeoutMs` bounds the whole
     * call; a sandbox whose agent does not answer in time is deleted, unless the create
     * passed an `idempotencyKey`. A create cancelled or timed out before the API answers may
     * still have made a sandbox: pass one `idempotencyKey` on the first attempt and every
     * retry so they all yield the same sandbox.
     */
    create(options: SandboxCreateOptions, requestOptions?: RequestOptions): Promise<Sandbox>;
    /** A handle on an existing sandbox, once its agent answers. `timeoutMs` bounds the whole call. */
    connect(id: string, requestOptions?: RequestOptions): Promise<Sandbox>;
    get(id: string, requestOptions?: RequestOptions): Promise<SandboxRecord>;
    /**
     * Newest first. `for await` yields every record; `await` gives the first page.
     * `requestOptions` apply to each page's request.
     */
    list(
      options?: SandboxListOptions,
      requestOptions?: RequestOptions,
    ): PagePromiseOf<SandboxRecord>;
    delete(id: string, requestOptions?: RequestOptions): Promise<SandboxRecord>;
  };
  readonly snapshots: Snapshots;
  /** Machine images, as `blacksmith image` manages them: run a recipe, publish the run, boot from it. */
  readonly images: Images;

  constructor(options: BlacksmithOptions = {}) {
    const apiKey = options.apiKey ?? environmentApiKey();
    if (!apiKey) throw new TypeError("apiKey is required: pass it or set BLACKSMITH_API_KEY");
    const { timeoutMs } = options;
    if (timeoutMs !== undefined && timeoutMs > 0 && timeoutMs < MIN_SAFE_TIMEOUT_MS) {
      console.warn(
        `@useblacksmith/sandbox: timeoutMs ${timeoutMs} is under ${MIN_SAFE_TIMEOUT_MS}ms; ` +
          "creating, pausing and resuming a sandbox can take longer and will time out",
      );
    }
    const cp = new HttpControlPlaneClient({
      apiKey,
      baseUrl: options.baseUrl,
      fetch: options.fetch,
      timeoutMs,
    });
    const attachOptions: SandboxAttachOptions = { fetch: options.fetch, timeoutMs };
    this.baseUrl = cp.baseUrl;
    this.sandboxes = {
      create: (createOptions, requestOptions) =>
        SandboxHandle.create(cp, createOptions, attachOptions, requestOptions),
      connect: (id, requestOptions) => SandboxHandle.connect(cp, id, attachOptions, requestOptions),
      get: (id, requestOptions) => cp.get(id, requestOptions),
      list: (listOptions, requestOptions) =>
        new PagePromise((cursor) =>
          cp.list(cursor === undefined ? listOptions : { ...listOptions, cursor }, requestOptions),
        ),
      delete: (id, requestOptions) => cp.delete(id, requestOptions),
    };
    const snapshots = cp.images.snapshots;
    this.snapshots = {
      create: (createOptions, requestOptions) => snapshots.create(createOptions, requestOptions),
      get: (id, requestOptions) => snapshots.get(id, requestOptions),
      list: (listOptions, requestOptions) =>
        new PagePromise((cursor) =>
          snapshots.list(
            cursor === undefined ? listOptions : { ...listOptions, cursor },
            requestOptions,
          ),
        ),
      delete: (id, requestOptions) => snapshots.delete(id, requestOptions),
    };
    this.images = cp.machineImages;
  }
}
