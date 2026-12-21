import { Injectable } from '@nestjs/common';
import type { Breaker } from './routing.js';

export type BreakerState = 'closed' | 'open' | 'half_open';

export interface AvailabilityView {
  key: string;
  state: BreakerState;
  failures: number;
  /** When an open breaker lets one attempt through again. Null unless open. */
  retryAt: string | null;
}

interface Entry {
  failures: number;
  openedAt: number | undefined;
  /** True while the one attempt a half-open breaker allows is running. */
  probing: boolean;
}

/**
 * What this process has seen of each model's availability, as a circuit breaker per
 * `provider/model`.
 *
 * Closed: attempts go through. After `failureThreshold` outage answers in a row the breaker
 * opens and the model is not tried for `cooldownSeconds`. Then it is half open: exactly one
 * attempt is let through; if it works the breaker closes, if it meets another outage the
 * breaker opens again. Only an outage or overload status from the provider counts as a failure;
 * a rejected request, a stopped turn or a broken sandbox says nothing about availability.
 *
 * Kept in memory, like the rate limits: it starts closed when the API restarts.
 */
@Injectable()
export class Availability {
  private readonly entries = new Map<string, Entry>();
  /** Replaced in tests. */
  now: () => number = () => Date.now();

  state(key: string, policy: Breaker): BreakerState {
    const entry = this.entries.get(key);
    if (entry?.openedAt === undefined) return 'closed';
    return this.now() - entry.openedAt >= policy.cooldownSeconds * 1000 ? 'half_open' : 'open';
  }

  /** True when an attempt may start. A half-open breaker says yes once, until that attempt reports back. */
  admit(key: string, policy: Breaker): boolean {
    const state = this.state(key, policy);
    if (state === 'closed') return true;
    if (state === 'open') return false;
    const entry = this.entries.get(key);
    if (entry === undefined || entry.probing) return false;
    entry.probing = true;
    return true;
  }

  success(key: string): void {
    this.entries.delete(key);
  }

  failure(key: string, policy: Breaker): void {
    const entry = this.entries.get(key) ?? { failures: 0, openedAt: undefined, probing: false };
    entry.failures += 1;
    // A failed probe opens it again at once; otherwise it opens at the threshold.
    if (entry.probing || entry.openedAt !== undefined || entry.failures >= policy.failureThreshold) entry.openedAt = this.now();
    entry.probing = false;
    this.entries.set(key, entry);
  }

  /** The attempt ended without saying anything about availability: a half-open breaker may probe again. */
  release(key: string): void {
    const entry = this.entries.get(key);
    if (entry !== undefined) entry.probing = false;
  }

  reset(key: string): void {
    this.entries.delete(key);
  }

  view(keys: ReadonlyArray<string>, policy: Breaker): AvailabilityView[] {
    return keys.map((key) => {
      const entry = this.entries.get(key);
      const state = this.state(key, policy);
      return {
        key,
        state,
        failures: entry?.failures ?? 0,
        retryAt: state === 'open' && entry?.openedAt !== undefined ? new Date(entry.openedAt + policy.cooldownSeconds * 1000).toISOString() : null,
      };
    });
  }
}

export const availabilityKey = (providerId: string, modelId: string): string => `${providerId}/${modelId}`;
