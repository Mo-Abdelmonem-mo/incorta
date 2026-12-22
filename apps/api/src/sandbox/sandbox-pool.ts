import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { PROVIDERS } from '../agents/catalog.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { Database } from '../database/database.js';
import { ProviderRegistry } from '../providers/provider-registry.js';
import { SettingsService } from '../settings/settings.service.js';
import { PROVIDER_DESTINATIONS, type ProviderDestinations, resolveDestination } from '../turns/provider-destination.js';
import type { OpenSandboxSession } from './opensandbox-session.js';
import { OpenSandboxService, type SandboxAccess } from './opensandbox.service.js';

/** Marks a sandbox as made by a pool, and by which deployment's pool. */
export const POOL_METADATA_KEY = 'incorta-pool';
const TICK_MS = 30_000;
/** Sandboxes a claim may try before it gives up and lets the caller create one. */
const CLAIM_ATTEMPTS = 2;
/**
 * How long a waiting sandbox gets to answer when it is handed out. A healthy one answers in
 * well under a second; a turn must not wait a minute on a dead one when it can create its own.
 */
const CLAIM_READY_SECONDS = 5;
/**
 * A labelled sandbox that nothing has a record of is removed only once it is older than this.
 * A younger one may still be in the hands of the step that creates it for the pool.
 */
export const ORPHAN_GRACE_MS = 90_000;
/**
 * The same for a sandbox a turn has taken, counted from then. Its age says nothing: it may have
 * waited for half an hour, and the turn records it on the chat only after moving the files in.
 */
export const TAKEN_GRACE_MS = 600_000;

export interface PoolStatus {
  /** Sandboxes kept ready per destination; 0 means the pool is off. */
  target: number;
  /** False while new turns are paused, after an emergency stop, or while the API is stopping. */
  replenishing: boolean;
  destinations: Array<{ host: string; ready: number }>;
  creating: number;
  /** Why the last attempt to create a sandbox failed, in general terms. Null when it did not. */
  lastFailure: string | null;
}

const keyOf = (access: SandboxAccess): string => [...access.allowedHosts].sort().join(',');

/**
 * A few sandboxes created ahead of time, so that a chat's first turn does not wait for one.
 *
 * What makes this safe to share between users is that nothing is shared: a pooled sandbox has
 * never held a credential, a file, an agent or a chat. It is created exactly like any other
 * sandbox, for one network destination (egress rules are fixed at creation), and then only
 * waits. Handing one out deletes its row in the same statement that selects it, so two
 * requests cannot get the same sandbox, and nothing ever puts a sandbox back.
 *
 * The rows live in PostgreSQL, so a restarted API finds its pool again; sandboxes it made but
 * never recorded, or took and never gave to a chat, are found by their metadata and removed.
 */
@Injectable()
export class SandboxPool implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(SandboxPool.name);
  private readonly target: number;
  /** Lets several deployments share one OpenSandbox server without touching each other's pool. */
  private readonly owner: string;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private creating = 0;
  private stopping = false;
  /** Set by an emergency stop; cleared only when an administrator allows new turns again. */
  private halted = false;
  /** Nothing is handed out before the first check against the server has finished. */
  private checked = false;
  private lastFailure: string | null = null;
  /** When each sandbox was handed to a turn. Forgotten once the server no longer has it. */
  private readonly taken = new Map<string, number>();
  /** Hand-outs under way: the row may already be deleted while `taken` does not have it yet. */
  private readonly claiming = new Set<Promise<unknown>>();

  constructor(
    @Inject(OpenSandboxService) private readonly sandboxes: OpenSandboxService,
    @Inject(Database) private readonly database: Database,
    @Inject(SettingsService) private readonly settings: SettingsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(PROVIDER_DESTINATIONS) private readonly destinations: ProviderDestinations,
    // The key in effect, stored or from the environment; none for a provider that is switched off.
    @Inject(ProviderRegistry) private readonly providers: Pick<ProviderRegistry, 'apiKey'>,
  ) {
    this.target = config.sandbox.warmPerDestination;
    this.owner = createHash('sha256').update(config.databaseUrl).digest('hex').slice(0, 16);
  }

  onApplicationBootstrap(): void {
    if (this.target === 0) {
      // A pool that was switched off must not leave sandboxes behind.
      void this.drainQuietly();
      return;
    }
    this.timer = setInterval(() => void this.maintain(), TICK_MS);
    this.timer.unref();
    void this.maintain();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopping = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    // Idle sandboxes are kept: the next start finds them in the table.
    await this.running?.catch(() => undefined);
  }

  /**
   * Takes a ready sandbox made for this destination, or returns undefined when there is none.
   * The caller owns what it gets and must record or destroy it.
   */
  async take(access: SandboxAccess): Promise<OpenSandboxSession | undefined> {
    if (this.target === 0 || this.stopping || this.halted || !this.checked) return undefined;
    const key = keyOf(access);
    try {
      for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
        const claim = this.claim(key);
        this.claiming.add(claim);
        const sandboxId = await claim.finally(() => this.claiming.delete(claim));
        if (sandboxId === undefined) return undefined;
        try {
          // The health check, and the start of this sandbox's own lifetime.
          return await this.sandboxes.resume(sandboxId, access, CLAIM_READY_SECONDS);
        } catch {
          this.lastFailure = 'a pooled sandbox did not answer and was removed';
          await this.sandboxes.destroy(sandboxId).catch(() => undefined);
        }
      }
      return undefined;
    } catch {
      // The pool is an optimisation: whatever is wrong with it, the turn creates its own sandbox.
      return undefined;
    } finally {
      void this.maintain();
    }
  }

  private async claim(key: string): Promise<string | undefined> {
    const { rows } = await this.database.query<{ sandboxId: string }>(
      `delete from warm_sandboxes where sandbox_id = (
         select sandbox_id from warm_sandboxes where pool_key = $1
         order by created_at for update skip locked limit 1
       ) returning sandbox_id as "sandboxId"`,
      [key],
    );
    const sandboxId = rows[0]?.sandboxId;
    if (sandboxId !== undefined) this.taken.set(sandboxId, Date.now());
    return sandboxId;
  }

  /** Removes every idle sandbox and stops making new ones until `allow` is called. */
  async drain(): Promise<number> {
    this.halted = true;
    return this.removeIdle('true');
  }

  /** Lets the pool fill again after an emergency stop. */
  allow(): void {
    this.halted = false;
    void this.maintain();
  }

  async status(): Promise<PoolStatus> {
    const counts = await this.database.query<{ key: string; ready: number }>(
      'select pool_key as key, count(*)::int as ready from warm_sandboxes group by pool_key',
    );
    const ready = new Map(counts.rows.map((row) => [row.key, row.ready]));
    const hosts = new Set([...this.wanted().map(keyOf), ...ready.keys()]);
    return {
      target: this.target,
      replenishing: this.target > 0 && !(await this.held()),
      destinations: [...hosts].sort().map((host) => ({ host, ready: ready.get(host) ?? 0 })),
      creating: this.creating,
      lastFailure: this.lastFailure,
    };
  }

  /** One pass: compare with the server, drop what is too old, then fill up. Passes never overlap. */
  maintain(): Promise<void> {
    this.running ??= this.pass()
      .catch((error: unknown) => {
        this.lastFailure = 'the pool could not be maintained';
        this.logger.warn(`Pool maintenance failed: ${error instanceof Error ? error.name : 'unknown error'}`);
      })
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  /** The destinations worth keeping a sandbox for: each provider that has a credential. */
  private wanted(): SandboxAccess[] {
    const accesses: SandboxAccess[] = [];
    for (const provider of Object.values(PROVIDERS)) {
      const apiKey = this.providers.apiKey(provider.id);
      if (apiKey === undefined) continue;
      try {
        const { credentialPolicy } = resolveDestination(this.destinations, provider, apiKey);
        accesses.push({ allowedHosts: [credentialPolicy.host] });
      } catch {
        // No usable destination for this provider: no turn could run there either.
      }
    }
    return accesses;
  }

  /** True while no sandbox may be made: the API is stopping, turns are paused, or after an emergency stop. */
  private async held(): Promise<boolean> {
    if (this.stopping || this.halted) return true;
    const settings = await this.settings.read();
    return settings.paused || settings.damaged.length > 0;
  }

  private async pass(): Promise<void> {
    if (this.target === 0 || this.stopping) return;
    await this.reconcile();
    // A sandbox is deleted by the server when its time runs out, used or not. One that has
    // waited for half of that time is replaced, so a chat never receives one about to expire.
    await this.removeIdle(`created_at < now() - make_interval(secs => ${Math.floor(this.config.sandbox.timeoutSeconds / 2)})`);
    for (const access of this.wanted()) {
      const key = keyOf(access);
      for (;;) {
        if (await this.held()) return;
        const { rows } = await this.database.query<{ ready: number }>(
          'select count(*)::int as ready from warm_sandboxes where pool_key = $1',
          [key],
        );
        if ((rows[0]?.ready ?? 0) >= this.target) break;
        // One at a time: creating sandboxes must not compete with a turn that needs one now.
        if (!(await this.add(access, key))) return;
      }
    }
  }

  private async add(access: SandboxAccess, key: string): Promise<boolean> {
    this.creating += 1;
    try {
      const sandbox = await this.sandboxes.create(access, undefined, { [POOL_METADATA_KEY]: this.owner });
      try {
        await this.database.query('insert into warm_sandboxes (sandbox_id, pool_key) values ($1, $2)', [sandbox.id, key]);
      } catch (error) {
        await sandbox.destroy().catch(() => undefined);
        throw error;
      }
      // An emergency stop that arrived meanwhile has already emptied the table.
      if (this.halted) await this.removeIdle('true');
      void sandbox.close().catch(() => undefined);
      this.lastFailure = null;
      return true;
    } catch (error) {
      this.lastFailure = 'a sandbox could not be created for the pool';
      this.logger.warn(`Could not add a sandbox to the pool: ${error instanceof Error ? error.name : 'unknown error'}`);
      return false;
    } finally {
      this.creating -= 1;
    }
  }

  private async removeIdle(condition: string): Promise<number> {
    const removed = await this.database.query<{ sandboxId: string }>(
      `delete from warm_sandboxes where ${condition} returning sandbox_id as "sandboxId"`,
    );
    await Promise.all(removed.rows.map((row) => this.sandboxes.destroy(row.sandboxId).catch(() => undefined)));
    return removed.rows.length;
  }

  private async drainQuietly(): Promise<void> {
    try {
      await this.removeIdle('true');
      await this.reconcile();
    } catch {
      // Nothing to clean up, or nothing reachable to clean it up with.
    }
    // A pool that is switched off has no failure to show: the warning above is in the log.
    this.lastFailure = null;
  }

  /**
   * Compares the table with the server: forgets rows whose sandbox is gone, and removes
   * sandboxes this pool made that neither wait in the table nor belong to a chat (the API died
   * between two steps). Runs at the start and before every fill.
   */
  private async reconcile(): Promise<void> {
    try {
      const listed = await this.sandboxes.listByMetadata({ [POOL_METADATA_KEY]: this.owner });
      const existing = new Set(listed.map((sandbox) => sandbox.id));
      const rows = await this.database.query<{ sandboxId: string }>('select sandbox_id as "sandboxId" from warm_sandboxes');
      const gone = rows.rows.map((row) => row.sandboxId).filter((id) => !existing.has(id));
      if (gone.length > 0) await this.database.query('delete from warm_sandboxes where sandbox_id = any($1::text[])', [gone]);
      const kept = await this.database.query<{ sandboxId: string }>(
        `select sandbox_id as "sandboxId" from warm_sandboxes
         union select sandbox_id from chats where sandbox_id is not null`,
      );
      const known = new Set(kept.rows.map((row) => row.sandboxId));
      await Promise.allSettled(this.claiming);
      for (const id of this.taken.keys()) if (!existing.has(id)) this.taken.delete(id);
      const now = Date.now();
      const abandoned = ({ id, createdAt }: { id: string; createdAt: Date }): boolean => {
        const takenAt = this.taken.get(id);
        return takenAt === undefined ? createdAt.getTime() < now - ORPHAN_GRACE_MS : takenAt < now - TAKEN_GRACE_MS;
      };
      const orphans = listed.filter((sandbox) => !known.has(sandbox.id) && abandoned(sandbox)).map((sandbox) => sandbox.id);
      await Promise.all(orphans.map((id) => this.sandboxes.destroy(id).catch(() => undefined)));
      if (orphans.length > 0) this.logger.warn(`Removed ${orphans.length} pooled sandbox(es) that no chat owned.`);
      this.checked = true;
    } catch (error) {
      this.lastFailure = 'the pool could not be checked against the sandbox server';
      this.logger.warn(`Pool check failed: ${error instanceof Error ? error.name : 'unknown error'}`);
    }
  }
}
