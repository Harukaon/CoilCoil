/**
 * When to stop knocking on a server's door.
 *
 * Every automatic path — the startup warm-up, each session's direct-tool load,
 * the Agent asking for tools or calling one — used to connect again whatever
 * the last attempt said. In one week of logs every configured server was
 * connected 71–74 times, including servers whose tokens had expired
 * (401 invalid_token) and one that answered 503 every time. Each of those
 * attempts paid a handshake and OAuth discovery to learn the same answer.
 *
 * Two rules, both for automatic attempts only; an explicit 检查状态 or 认证
 * always goes through:
 * - Rejected credentials (needs-auth, or the server answered 401/403) wait for
 *   the user to authorize again. Retrying cannot fix them.
 * - Any other failure backs off exponentially: 30 s, 1 min, 2 min … 30 min,
 *   cleared by the first success.
 */
export const AUTO_RETRY_BASE_MS = 30_000;
export const AUTO_RETRY_MAX_MS = 30 * 60_000;

/** How long to wait after the `streak`-th consecutive failure. */
export function autoRetryDelay(streak: number): number {
  return Math.min(AUTO_RETRY_BASE_MS * 2 ** Math.max(0, streak - 1), AUTO_RETRY_MAX_MS);
}

/** The server answered and refused the credentials; only a new login helps. */
export function isCredentialRejection(httpStatus: number | undefined): boolean {
  return httpStatus === 401 || httpStatus === 403;
}

/**
 * Backoff for the standalone SSE stream (the GET a Streamable HTTP client keeps
 * open for server-initiated messages).
 *
 * The SDK reconnects that stream on its own and resets its retry count every
 * time a reconnect succeeds, so a stream that a proxy or server cuts after a few
 * seconds is reopened forever: one server logged a disconnect every 8.5 s
 * (median) for a week, about 6,000 in all. The SDK cannot see the pattern
 * because each stream did open fine. This looks at how long the previous stream
 * lasted, start to start: a stream that died young doubles the wait before the
 * next one (1 s up to 5 min); one that lived past `stableMs` resets it.
 */
export class SseReconnectBackoff {
  private lastStart?: number;
  private delay = 0;

  constructor(
    private readonly stableMs = 60_000,
    private readonly baseMs = 1_000,
    private readonly maxMs = 5 * 60_000,
  ) {}

  /** The wait before a stream that is about to open at `now`. */
  next(now: number): number {
    const shortLived = this.lastStart !== undefined && now - this.lastStart < this.stableMs;
    this.delay = shortLived ? Math.min(this.delay ? this.delay * 2 : this.baseMs, this.maxMs) : 0;
    return this.delay;
  }

  /** Record when the stream actually opened, after any wait. */
  started(at: number): void {
    this.lastStart = at;
  }
}

/** Resolves after `ms`, or rejects as soon as `signal` aborts (the transport closed). */
export function waitUnlessAborted(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
