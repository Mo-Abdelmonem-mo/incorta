import { Injectable } from '@nestjs/common';
import { ApiError } from './api-error.js';

const PRUNE_ABOVE = 10_000;

/**
 * Fixed-window request counters, kept in this process. The product runs one API process, so
 * the counts are complete; they start again when it restarts.
 */
@Injectable()
export class RateLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();

  /** Counts one use of `key`. Refuses with 429 once `limit` uses fell in the current window. */
  take(key: string, limit: number, windowSeconds: number): void {
    const now = Date.now();
    if (this.windows.size > PRUNE_ABOVE) {
      for (const [name, window] of this.windows) if (window.resetAt <= now) this.windows.delete(name);
    }
    const current = this.windows.get(key);
    if (current === undefined || current.resetAt <= now) {
      this.windows.set(key, { count: 1, resetAt: now + windowSeconds * 1000 });
      return;
    }
    current.count += 1;
    if (current.count > limit) {
      throw new ApiError(429, 'rate_limited', 'Too many requests. Try again shortly.');
    }
  }

  /**
   * Takes back one use of `key`, for a counter that should only hold failures: the use is
   * counted before its outcome is known, so that attempts made at the same moment are all
   * counted, and given back when it turned out well.
   */
  giveBack(key: string): void {
    const current = this.windows.get(key);
    if (current !== undefined && current.count > 0) current.count -= 1;
  }

  /** Starts `key` afresh, for a counter that should only hold failures. */
  forget(key: string): void {
    this.windows.delete(key);
  }
}
