export interface RateLimitState {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Seconds until the window resets. */
  reset: number;
  windowSeconds: number;
}

/**
 * Fixed-window, in-process rate limiter. Good enough for one replica;
 * see ROADMAP.md for a Postgres-backed limiter for several replicas.
 */
export class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(private readonly windowMs = 60_000) {}

  /** Count one request and report the budget left. */
  take(key: string, limit: number, now = Date.now()): RateLimitState {
    let w = this.windows.get(key);
    if (!w || now - w.start >= this.windowMs) {
      w = { start: now, count: 0 };
      this.windows.set(key, w);
    }
    const reset = Math.max(1, Math.ceil((w.start + this.windowMs - now) / 1000));
    const windowSeconds = Math.round(this.windowMs / 1000);
    if (w.count >= limit) return { allowed: false, limit, remaining: 0, reset, windowSeconds };
    w.count += 1;
    return { allowed: true, limit, remaining: limit - w.count, reset, windowSeconds };
  }

  /** Returns 0 when allowed, otherwise the seconds to wait. */
  hit(key: string, limit: number, now = Date.now()): number {
    const s = this.take(key, limit, now);
    return s.allowed ? 0 : s.reset;
  }
}

/** IETF RateLimit header fields (draft-ietf-httpapi-ratelimit-headers), as also sent by many APIs. */
export function rateLimitHeaders(s: RateLimitState): Record<string, string> {
  return {
    "ratelimit-limit": String(s.limit),
    "ratelimit-remaining": String(s.remaining),
    "ratelimit-reset": String(s.reset),
    "ratelimit-policy": `${s.limit};w=${s.windowSeconds}`,
  };
}
