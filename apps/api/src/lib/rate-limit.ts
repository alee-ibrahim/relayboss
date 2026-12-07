/**
 * Fixed-window, in-process rate limiter. Good enough for one replica;
 * see ROADMAP.md for a Postgres-backed limiter for several replicas.
 */
export class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(private readonly windowMs = 60_000) {}

  /** Returns 0 when allowed, otherwise the seconds to wait. */
  hit(key: string, limit: number, now = Date.now()): number {
    const w = this.windows.get(key);
    if (!w || now - w.start >= this.windowMs) {
      this.windows.set(key, { start: now, count: 1 });
      return 0;
    }
    if (w.count >= limit) return Math.ceil((w.start + this.windowMs - now) / 1000);
    w.count += 1;
    return 0;
  }
}
