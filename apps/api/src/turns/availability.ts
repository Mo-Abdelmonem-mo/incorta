import { Inject, Injectable, type OnApplicationShutdown, type OnModuleInit, Optional } from '@nestjs/common';
import { createClient } from 'redis';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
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
 * Decisions are made from memory, so admission never waits on Redis. Every change is also
 * written to one Redis hash and read back when the API starts, so an open breaker stays open
 * across a restart for the rest of its cool-down. While Redis is unreachable the state is only
 * in memory, as it was before; a model is then tried again after a restart, never refused for good.
 */
@Injectable()
export class Availability implements OnModuleInit, OnApplicationShutdown {
  private readonly entries = new Map<string, Entry>();
  private readonly client: ReturnType<typeof createClient> | undefined;
  private readonly hash: string;
  /** Replaced in tests. */
  now: () => number = () => Date.now();

  /** Without a configuration, as in unit tests, nothing is stored anywhere but here. */
  constructor(@Optional() @Inject(APP_CONFIG) config?: AppConfig) {
    this.hash = `${config?.redisKeyPrefix ?? ''}breakers`;
    if (config === undefined) return;
    this.client = createClient({
      url: config.redisUrl,
      disableOfflineQueue: true,
      socket: { connectTimeout: 3000, reconnectStrategy: (retries) => Math.min(retries * 200, 2000) },
    });
    this.client.on('error', () => undefined);
  }

  async onModuleInit(): Promise<void> {
    if (this.client === undefined) return;
    try {
      await this.client.connect();
      await this.load();
    } catch {
      // The API starts without Redis; the breakers then start closed.
    }
  }

  onApplicationShutdown(): void {
    this.client?.destroy();
  }

  /** Reads what was stored. Entries that are not exactly what this class writes are ignored. */
  async load(): Promise<void> {
    if (this.client === undefined) return;
    const stored = await this.client.hGetAll(this.hash);
    for (const [key, value] of Object.entries(stored)) {
      try {
        const { failures, openedAt } = JSON.parse(value) as { failures?: unknown; openedAt?: unknown };
        if (typeof failures !== 'number' || !Number.isInteger(failures) || failures < 0) continue;
        if (openedAt !== undefined && openedAt !== null && typeof openedAt !== 'number') continue;
        // An attempt that was running when the API stopped is over: nothing is probing now.
        this.entries.set(key, { failures, openedAt: typeof openedAt === 'number' ? openedAt : undefined, probing: false });
      } catch {
        // Not ours.
      }
    }
  }

  private persist(key: string): void {
    if (this.client === undefined) return;
    const entry = this.entries.get(key);
    const write = entry === undefined
      ? this.client.hDel(this.hash, key)
      : this.client.hSet(this.hash, key, JSON.stringify({ failures: entry.failures, openedAt: entry.openedAt ?? null }));
    void write.catch(() => undefined);
  }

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
    if (this.entries.delete(key)) this.persist(key);
  }

  failure(key: string, policy: Breaker): void {
    const entry = this.entries.get(key) ?? { failures: 0, openedAt: undefined, probing: false };
    entry.failures += 1;
    // A failed probe opens it again at once; otherwise it opens at the threshold.
    if (entry.probing || entry.openedAt !== undefined || entry.failures >= policy.failureThreshold) entry.openedAt = this.now();
    entry.probing = false;
    this.entries.set(key, entry);
    this.persist(key);
  }

  /** The attempt ended without saying anything about availability: a half-open breaker may probe again. */
  release(key: string): void {
    const entry = this.entries.get(key);
    if (entry !== undefined) entry.probing = false;
  }

  reset(key: string): void {
    this.entries.delete(key);
    this.persist(key);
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
