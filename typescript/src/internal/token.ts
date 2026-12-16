export interface AgentToken {
  token: string;
  expiresAt: Date;
}

/** `timeoutMs` bounds the request for a new token; `0` leaves it unbounded. */
export type TokenProvider = (options?: { timeoutMs?: number }) => Promise<AgentToken>;

/** How long one caller waits for a token, and for how long a refresh it starts may run. */
export interface TokenWait {
  signal?: AbortSignal;
  /** `0` or omitted waits for as long as the refresh takes. */
  timeoutMs?: number;
  /** For a refresh this call starts, not one it joins. */
  refreshTimeoutMs?: number;
}

/** A caller stopped waiting for a token; the refresh it waited on may still finish. */
export class TokenWaitTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`no token within ${timeoutMs}ms`);
    this.name = "TimeoutError";
  }
}

/** Fraction of a token's lifetime after which the next request refreshes it. */
export const DEFAULT_REFRESH_FRACTION = 0.8;

interface CachedToken extends AgentToken {
  refreshAtMs: number;
}

/**
 * Caches the current agent token, refreshing it proactively at
 * `refreshFraction` of its lifetime and on demand after a `token_expired`.
 * Concurrent callers share one in-flight refresh.
 */
export class TokenSource {
  private readonly provider: TokenProvider;
  private readonly refreshFraction: number;
  private readonly now: () => number;
  private cached: CachedToken | undefined;
  private inflight: Promise<string> | undefined;

  constructor(options: {
    tokenProvider: TokenProvider;
    refreshFraction?: number;
    now?: () => number;
  }) {
    this.provider = options.tokenProvider;
    this.refreshFraction = options.refreshFraction ?? DEFAULT_REFRESH_FRACTION;
    this.now = options.now ?? Date.now;
  }

  /**
   * Callers share one refresh, so `wait.signal` and `wait.timeoutMs` end this caller's wait
   * and leave the refresh running for the others.
   */
  async get(wait: TokenWait = {}): Promise<string> {
    if (this.cached && this.now() < this.cached.refreshAtMs) return this.cached.token;
    const { signal, timeoutMs = 0 } = wait;
    signal?.throwIfAborted();
    const refresh = this.refresh(wait.refreshTimeoutMs);
    if (!signal && timeoutMs <= 0) return refresh;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const stopped = new Promise<never>((_, reject) => {
      if (timeoutMs > 0) {
        timer = setTimeout(() => reject(new TokenWaitTimeoutError(timeoutMs)), timeoutMs);
      }
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([refresh, stopped]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }

  /** Drops the cached token so the next `get()` mints a fresh one. */
  invalidate(token?: string): void {
    if (token !== undefined && this.cached?.token !== token) return;
    this.cached = undefined;
  }

  private refresh(timeoutMs?: number): Promise<string> {
    if (this.inflight) return this.inflight;
    this.inflight = this.provider(timeoutMs === undefined ? undefined : { timeoutMs })
      .then((fresh) => {
        const issuedMs = this.now();
        const lifetimeMs = Math.max(0, fresh.expiresAt.getTime() - issuedMs);
        this.cached = {
          ...fresh,
          refreshAtMs: issuedMs + lifetimeMs * this.refreshFraction,
        };
        return fresh.token;
      })
      .finally(() => {
        this.inflight = undefined;
      });
    return this.inflight;
  }
}
