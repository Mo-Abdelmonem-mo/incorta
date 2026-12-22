import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Sessions } from '../src/auth/principal.js';
import type { OpenSandboxSession } from '../src/sandbox/opensandbox-session.js';
import type { OpenSandboxService, SandboxAccess } from '../src/sandbox/opensandbox.service.js';
import { ORPHAN_GRACE_MS, POOL_METADATA_KEY, type PoolStatus, SandboxPool, TAKEN_GRACE_MS } from '../src/sandbox/sandbox-pool.js';
import { ProviderRegistry } from '../src/providers/provider-registry.js';
import { SettingsService } from '../src/settings/settings.service.js';
import { resetTestData, startApi, type TestApi, testConfig, TestUser, until } from './support/backend.js';
import { ScriptedRunner } from './support/scripted-runner.js';

const ADMIN_EMAIL = 'pool-admin@example.test';
const ADMIN_PASSWORD = 'a synthetic test password';
/**
 * The test credential is synthetic, and a synthetic credential is only ever sent to a stand-in:
 * with the provider's own address as the destination the pool keeps nothing at all.
 */
const HOST = 'stand-in.test';
const DESTINATIONS = { mode: 'stand-in', origins: { anthropic: `http://${HOST}` } } as const;
const ANTHROPIC: SandboxAccess = { allowedHosts: [HOST] };

/**
 * Stands in for the OpenSandbox server, so that the pool's own rules can be tested without
 * one: which sandboxes it asks for, which it hands out, and which it removes. The same rules
 * are exercised against real sandboxes in `sandbox-pool.integration.test.ts`.
 */
class FakeSandboxes {
  readonly created: Array<{ id: string; access: SandboxAccess; metadata: Record<string, string> | undefined }> = [];
  readonly alive = new Set<string>();
  readonly unhealthy = new Set<string>();
  readonly destroyed: string[] = [];
  readonly resumed: Array<{ id: string; access: SandboxAccess }> = [];
  readonly readyTimeouts: Array<number | undefined> = [];
  /** Sandboxes on the server that carry the pool's label without the pool having a record of them. */
  readonly labelled = new Map<string, Date>();
  failCreate = false;
  createDelayMs = 0;

  private session(id: string): OpenSandboxSession {
    return { id, destroy: () => this.destroy(id), close: () => Promise.resolve() } as unknown as OpenSandboxSession;
  }

  async create(access: SandboxAccess, _signal?: AbortSignal, metadata?: Record<string, string>): Promise<OpenSandboxSession> {
    if (this.createDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.createDelayMs));
    if (this.failCreate) throw new Error('The server refused to create a sandbox.');
    const id = `warm-${crypto.randomUUID()}`;
    this.created.push({ id, access, metadata });
    this.alive.add(id);
    if (metadata?.[POOL_METADATA_KEY] !== undefined) this.labelled.set(id, new Date());
    return this.session(id);
  }

  resume(id: string, access: SandboxAccess, readyTimeoutSeconds?: number): Promise<OpenSandboxSession> {
    this.readyTimeouts.push(readyTimeoutSeconds);
    if (!this.alive.has(id) || this.unhealthy.has(id)) return Promise.reject(new Error('The sandbox did not answer.'));
    this.resumed.push({ id, access });
    return Promise.resolve(this.session(id));
  }

  destroy(id: string): Promise<void> {
    this.alive.delete(id);
    this.destroyed.push(id);
    return Promise.resolve();
  }

  listByMetadata(): Promise<Array<{ id: string; createdAt: Date }>> {
    return Promise.resolve([...this.labelled].filter(([id]) => this.alive.has(id)).map(([id, createdAt]) => ({ id, createdAt })));
  }
}

describe('warm sandbox pool', () => {
  const config = testConfig();
  let api: TestApi;
  let admin: TestUser;
  let fake: FakeSandboxes;
  const pools: SandboxPool[] = [];

  const newPool = (target: number, sandboxes: FakeSandboxes = fake): SandboxPool => {
    const pool = new SandboxPool(
      sandboxes as unknown as OpenSandboxService,
      api.database,
      api.app.get(SettingsService),
      testConfig({ WARM_SANDBOXES: String(target) }),
      DESTINATIONS,
      api.app.get(ProviderRegistry),
    );
    pools.push(pool);
    return pool;
  };
  const waiting = async (): Promise<string[]> =>
    (await api.database.query<{ id: string }>('select sandbox_id as id from warm_sandboxes order by created_at')).rows.map((row) => row.id);
  const setPaused = async (paused: boolean): Promise<void> => {
    expect((await admin.request('PUT', '/admin/pause', { paused })).status).toBe(200);
  };

  beforeAll(async () => {
    await resetTestData(config);
    api = await startApi(config, new ScriptedRunner());
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const signedIn = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
    if (signedIn === undefined) throw new Error('The administrator could not sign in.');
    admin = signedIn;
  });

  beforeEach(async () => {
    fake = new FakeSandboxes();
    await api.database.query('truncate warm_sandboxes');
  });

  afterEach(async () => {
    for (const pool of pools.splice(0)) await pool.onApplicationShutdown();
    await setPaused(false);
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await api.close();
  });

  it('keeps the configured number ready for each provider that has a credential, and no credential in any of them', async () => {
    const pool = newPool(2);
    await pool.maintain();

    expect(await waiting()).toHaveLength(2);
    expect(fake.created).toHaveLength(2);
    for (const sandbox of fake.created) {
      // The same deny-by-default sandbox a turn would create, for one destination, and nothing
      // that would let a credential be brokered into it.
      expect(sandbox.access).toEqual({ allowedHosts: [HOST] });
      expect(sandbox.metadata?.[POOL_METADATA_KEY]).toMatch(/^[0-9a-f]{16}$/);
    }
    expect(await pool.status()).toEqual({
      target: 2,
      replenishing: true,
      destinations: [{ host: HOST, ready: 2 }],
      creating: 0,
      lastFailure: null,
    } satisfies PoolStatus);

    // A second pass has nothing to do.
    await pool.maintain();
    expect(fake.created).toHaveLength(2);
  });

  it('gives each sandbox to exactly one of many simultaneous requests, and never takes one back', async () => {
    const pool = newPool(2);
    await pool.maintain();
    const first = await waiting();
    // Nothing new can be made, so the two that wait are all there is.
    fake.failCreate = true;

    const taken = await Promise.all(Array.from({ length: 12 }, () => pool.take(ANTHROPIC)));
    const ids = taken.flatMap((sandbox) => (sandbox === undefined ? [] : [sandbox.id]));
    expect(ids.sort()).toEqual([...first].sort());
    expect(taken.filter((sandbox) => sandbox === undefined)).toHaveLength(10);

    await pool.maintain();
    expect(await waiting()).toEqual([]);
    expect((await pool.status()).lastFailure).toBe('a sandbox could not be created for the pool');

    // Once sandboxes can be made again the pool refills with new ones, never with one it gave out.
    fake.failCreate = false;
    await pool.maintain();
    const refilled = await waiting();
    expect(refilled).toHaveLength(2);
    expect(refilled.filter((id) => ids.includes(id))).toEqual([]);
    // Handing one out did not remove it: it now belongs to whoever took it.
    expect(fake.destroyed).toEqual([]);
  });

  it('hands out the oldest first, attached with the access of the turn that takes it', async () => {
    const pool = newPool(2);
    await pool.maintain();
    const [oldest] = await waiting();
    fake.failCreate = true;

    const turnAccess: SandboxAccess = { allowedHosts: [HOST], credentialLifetimeSeconds: 90 };
    const sandbox = await pool.take(turnAccess);
    expect(sandbox?.id).toBe(oldest);
    expect(fake.resumed).toEqual([{ id: oldest, access: turnAccess }]);
    // A turn does not wait long on a pooled sandbox: it can always create its own.
    expect(fake.readyTimeouts).toEqual([5]);
  });

  it('gives nothing to a turn bound for another destination', async () => {
    const pool = newPool(1);
    await pool.maintain();
    expect(await pool.take({ allowedHosts: ['api.openai.com'] })).toBeUndefined();
    expect(await pool.take({ allowedHosts: [HOST, 'example.test'] })).toBeUndefined();
    expect(await waiting()).toHaveLength(1);
  });

  it('removes a sandbox that fails its health check and tries the next one', async () => {
    const pool = newPool(2);
    await pool.maintain();
    const [dead, healthy] = await waiting();
    fake.unhealthy.add(dead ?? '');
    fake.failCreate = true;

    expect((await pool.take(ANTHROPIC))?.id).toBe(healthy);
    expect(fake.destroyed).toEqual([dead]);
    await pool.maintain();
    expect(await waiting()).toEqual([]);
  });

  it('returns nothing, so the turn creates its own sandbox, when every candidate is dead or the pool is empty', async () => {
    const pool = newPool(2);
    await pool.maintain();
    for (const id of await waiting()) fake.unhealthy.add(id);
    fake.failCreate = true;

    expect(await pool.take(ANTHROPIC)).toBeUndefined();
    expect(fake.destroyed).toHaveLength(2);
    expect(await pool.take(ANTHROPIC)).toBeUndefined();
  });

  it('records a failed creation and tries again on a later pass, without leaving a row behind', async () => {
    const pool = newPool(2);
    fake.failCreate = true;
    await pool.maintain();
    expect(await waiting()).toEqual([]);
    expect((await pool.status()).lastFailure).toBe('a sandbox could not be created for the pool');

    fake.failCreate = false;
    await pool.maintain();
    expect(await waiting()).toHaveLength(2);
    expect((await pool.status()).lastFailure).toBeNull();
  });

  it('replaces sandboxes that have waited for half of their lifetime', async () => {
    const pool = newPool(2);
    await pool.maintain();
    const old = await waiting();
    await api.database.query("update warm_sandboxes set created_at = now() - interval '31 minutes'");

    await pool.maintain();
    const fresh = await waiting();
    expect(fresh).toHaveLength(2);
    expect(fresh.filter((id) => old.includes(id))).toEqual([]);
    expect([...fake.destroyed].sort()).toEqual([...old].sort());
  });

  it('makes no sandbox while new turns are paused, and fills again when they are allowed', async () => {
    const pool = newPool(2);
    await setPaused(true);
    await pool.maintain();
    expect(fake.created).toEqual([]);
    expect((await pool.status()).replenishing).toBe(false);

    await setPaused(false);
    await pool.maintain();
    expect(await waiting()).toHaveLength(2);
  });

  it('is emptied by an emergency stop and stays empty until an administrator allows turns again', async () => {
    const pool = newPool(2);
    await pool.maintain();
    const idle = await waiting();

    expect(await pool.drain()).toBe(2);
    expect(await waiting()).toEqual([]);
    expect([...fake.destroyed].sort()).toEqual([...idle].sort());
    expect(await pool.take(ANTHROPIC)).toBeUndefined();
    await pool.maintain();
    expect(fake.created).toHaveLength(2);
    expect((await pool.status()).replenishing).toBe(false);

    pool.allow();
    await pool.maintain();
    expect(await waiting()).toHaveLength(2);
  });

  it('removes a sandbox whose creation was still under way when the emergency stop arrived', async () => {
    const pool = newPool(1);
    fake.createDelayMs = 300;
    const filling = pool.maintain();
    await until(async () => (await pool.status()).creating === 1);
    await pool.drain();
    await filling;

    expect(fake.created).toHaveLength(1);
    expect(await waiting()).toEqual([]);
    expect(fake.alive.size).toBe(0);
  });

  it('after a restart keeps what still waits, forgets what is gone, and removes what no chat owns', async () => {
    const earlier = newPool(2);
    await earlier.maintain();
    const kept = await waiting();
    await earlier.onApplicationShutdown();
    // Shutting down leaves the idle sandboxes for the next start.
    expect(fake.destroyed).toEqual([]);

    // A row whose sandbox the server has since deleted.
    await api.database.query("insert into warm_sandboxes (sandbox_id, pool_key) values ('gone', $1)", [HOST]);
    // Taken from the pool and recorded on a chat: it is that chat's sandbox now.
    const user = await TestUser.signIn(api.url);
    const chat = await user.createChat();
    const longAgo = new Date(Date.now() - ORPHAN_GRACE_MS - 1000);
    fake.alive.add('owned');
    fake.labelled.set('owned', longAgo);
    await api.database.query('update chats set sandbox_id = $1 where id = $2', ['owned', chat.id]);
    // Created or taken, and then the API died before anything recorded it.
    fake.alive.add('orphan');
    fake.labelled.set('orphan', longAgo);
    // The same, but so recent that a turn may be about to record it: left alone for now.
    fake.alive.add('just-taken');
    fake.labelled.set('just-taken', new Date());

    const restarted = newPool(2);
    restarted.onApplicationBootstrap();
    await until(() => fake.destroyed.includes('orphan'));
    await restarted.maintain();

    expect(fake.destroyed).toEqual(['orphan']);
    expect(fake.alive.has('owned')).toBe(true);
    expect(fake.alive.has('just-taken')).toBe(true);
    expect(await waiting()).toEqual(kept);
    expect(fake.created).toHaveLength(2);
    await api.database.query('update chats set sandbox_id = null where id = $1', [chat.id]);
  });

  it('leaves a sandbox alone while the turn that took it still moves the files in, however long it had waited', async () => {
    const pool = newPool(2);
    await pool.maintain();
    // They have waited longer than the time after which an unrecorded sandbox counts as abandoned.
    for (const id of fake.labelled.keys()) fake.labelled.set(id, new Date(Date.now() - ORPHAN_GRACE_MS - 1000));
    const taken = await pool.take(ANTHROPIC);
    if (taken === undefined) throw new Error('The pool handed nothing out.');

    // Taking one starts a pass, which compares the pool with the server. No chat names it yet.
    await pool.maintain();
    await pool.maintain();
    expect(fake.destroyed).toEqual([]);
    expect(fake.alive.has(taken.id)).toBe(true);

    // The turn never recorded it and never removed it either: it goes in the end.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + TAKEN_GRACE_MS + 1000);
    await pool.maintain();
    expect(fake.destroyed).toEqual([taken.id]);
  });

  it('hands nothing out before it has compared its records with the server', async () => {
    const earlier = newPool(1);
    await earlier.maintain();
    await earlier.onApplicationShutdown();

    const restarted = newPool(1);
    expect(await restarted.take(ANTHROPIC)).toBeUndefined();
    expect(await waiting()).toHaveLength(1);
    await restarted.maintain();
    expect((await restarted.take(ANTHROPIC))?.id).toBeDefined();
  });

  it('does nothing when the size is zero, and removes what an earlier configuration left waiting', async () => {
    const earlier = newPool(1);
    await earlier.maintain();
    const [left] = await waiting();
    await earlier.onApplicationShutdown();

    const off = newPool(0);
    off.onApplicationBootstrap();
    await until(() => fake.destroyed.includes(left ?? ''));
    expect(await waiting()).toEqual([]);
    expect(await off.take(ANTHROPIC)).toBeUndefined();
    await off.maintain();
    expect(fake.created).toHaveLength(1);
    expect(await off.status()).toMatchObject({ target: 0, replenishing: false });
  });

  it('never keeps more than the configured number, however often it is asked to fill', async () => {
    const pool = newPool(2);
    fake.createDelayMs = 20;
    await Promise.all(Array.from({ length: 10 }, () => pool.maintain()));
    await pool.maintain();
    expect(fake.created).toHaveLength(2);
    expect(await waiting()).toHaveLength(2);
  });

  describe('in the control center', () => {
    it('shows the pool on the limits screen and reports it as off in this configuration', async () => {
      const view = await admin.json<{ pool: PoolStatus }>('GET', '/admin/limits');
      expect(view.pool).toEqual({
        target: 0,
        replenishing: false,
        // The application's own destination is the provider, which a synthetic credential never reaches.
        destinations: [],
        creating: 0,
        lastFailure: null,
      });
    });

    it('empties the pool on an emergency stop and lets it fill only when turns are allowed again', async () => {
      const pool = api.app.get(SandboxPool);
      const drain = vi.spyOn(pool, 'drain');
      const allow = vi.spyOn(pool, 'allow');

      expect((await admin.request('POST', '/admin/emergency-stop')).status).toBe(200);
      expect(drain).toHaveBeenCalledTimes(1);
      expect(allow).not.toHaveBeenCalled();

      await setPaused(true);
      expect(allow).not.toHaveBeenCalled();
      await setPaused(false);
      expect(allow).toHaveBeenCalledTimes(1);
    });

    it('accepts a pool size only inside its fixed bounds', () => {
      expect(() => testConfig({ WARM_SANDBOXES: '5' })).toThrow();
      expect(() => testConfig({ WARM_SANDBOXES: '-1' })).toThrow();
      expect(testConfig({ WARM_SANDBOXES: '4' }).sandbox.warmPerDestination).toBe(4);
      expect(testConfig({ WARM_SANDBOXES: undefined }).sandbox.warmPerDestination).toBe(2);
      expect(testConfig({ WARM_SANDBOXES: '0' }).sandbox.warmPerDestination).toBe(0);
    });
  });
});
