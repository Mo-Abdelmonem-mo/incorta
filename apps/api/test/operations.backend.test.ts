import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Sessions } from '../src/auth/principal.js';
import { ApiError } from '../src/common/api-error.js';
import { type SandboxInventoryItem, SandboxLifecycle, type SnapshotInfo } from '../src/sandbox/sandbox-lifecycle.js';
import { resetTestData, startApi, type TestApi, testConfig, TestUser } from './support/backend.js';
import { ScriptedRunner } from './support/scripted-runner.js';

const ADMIN_EMAIL = 'admin@example.test';
const ADMIN_PASSWORD = 'a synthetic test password';
const NO_ID = '00000000-0000-4000-8000-000000000000';
/** Stands for what a user wrote: a chat's title is made from its first message. */
const TITLE = 'SECRET-TITLE about salaries';
const SAVED: SnapshotInfo = { version: 3, bytes: 2048, entries: 4, createdAt: '2026-12-21T10:00:00.000Z' };

/**
 * Stands in for the sandbox lifecycle: these tests are about the control center's routes
 * (who may call them, what they return, what they record), not about saving a workspace.
 */
class FakeLifecycle {
  snapshotsAvailable = true;
  items: SandboxInventoryItem[] = [];
  refusal: ApiError | undefined;
  readonly calls: string[] = [];

  inventory(): Promise<SandboxInventoryItem[]> {
    return Promise.resolve(this.items);
  }
  save(chatId: string, reason: string): Promise<SnapshotInfo> {
    return this.act(`save ${chatId} ${reason}`, SAVED);
  }
  stop(chatId: string, reason: string): Promise<SnapshotInfo> {
    return this.act(`stop ${chatId} ${reason}`, SAVED);
  }
  remove(chatId: string): Promise<void> {
    return this.act(`remove ${chatId}`, undefined);
  }
  // What the rest of the application asks of the lifecycle; nothing here depends on it.
  touch(): void {
    return;
  }
  status(): Promise<{ state: 'none'; savedAt: null; error: null }> {
    return Promise.resolve({ state: 'none', savedAt: null, error: null });
  }
  latest(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
  discardSaved(): Promise<void> {
    return Promise.resolve();
  }

  private act<Result>(call: string, result: Result): Promise<Result> {
    this.calls.push(call);
    return this.refusal === undefined ? Promise.resolve(result) : Promise.reject(this.refusal);
  }
}

interface ChatUsage {
  chatId: string;
  ownerId: string;
  ownerEmail: string;
  agentId: string;
  modelId: string;
  providerId: string;
  playground: boolean;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  usageCostMicroUsd: number;
  reportedCostMicroUsd: number;
  chargedMicroUsd: number;
  lastActivityAt: string;
}
interface ChatUsagePage {
  total: number;
  limit: number;
  offset: number;
  chats: ChatUsage[];
}
interface SeriesPoint {
  bucket: string;
  turns: number;
  failed: number;
  usageCostMicroUsd: number;
  firstOutputP50: number | null;
  firstOutputP95: number | null;
  activeP50: number | null;
  sandboxNew: number;
  sandboxPooled: number;
  sandboxReused: number;
}
interface SeriesView {
  window: string;
  points: SeriesPoint[];
}

const ROUTES: ReadonlyArray<[method: string, path: string]> = [
  ['GET', '/admin/usage/chats'],
  ['GET', '/admin/series'],
  ['GET', '/admin/sandboxes'],
  ['POST', `/admin/sandboxes/${NO_ID}/snapshot`],
  ['POST', `/admin/sandboxes/${NO_ID}/stop`],
  ['DELETE', `/admin/sandboxes/${NO_ID}`],
];

describe('operational controls', () => {
  const config = testConfig();
  const lifecycle = new FakeLifecycle();
  let api: TestApi;
  let admin: TestUser;
  let user: TestUser;
  let owner: { userId: string; email: string };
  let chatA = '';
  let chatB = '';

  const sum = (points: SeriesPoint[], pick: (point: SeriesPoint) => number): number => points.reduce((total, point) => total + pick(point), 0);
  const audits = async (action: string): Promise<Array<{ target: string | null; detail: unknown; actor: string | null }>> =>
    (
      await api.database.query<{ target: string | null; detail: unknown; actor: string | null }>(
        `select audit_log.target, audit_log.detail, users.email as actor from audit_log left join users on users.id = audit_log.actor_id
         where audit_log.action = $1 order by audit_log.id`,
        [action],
      )
    ).rows;

  const newChat = async (title: string): Promise<string> => {
    const { rows } = await api.database.query<{ id: string }>(
      `insert into chats (owner_id, title, agent_id, provider_id, model_id) values ($1, $2, 'claude-code', 'anthropic', 'claude-sonnet-5-5') returning id`,
      [owner.userId, title],
    );
    return rows[0]?.id ?? '';
  };
  /** A turn as a record, written directly: the scripted agent reports no cache tokens and gives up on nothing. */
  const newTurn = async (chatId: string | null, turn: Record<string, unknown>): Promise<void> => {
    const row: Record<string, unknown> = {
      chat_id: chatId,
      owner_id: owner.userId,
      client_request_id: crypto.randomUUID(),
      status: 'completed',
      assistant_message_id: crypto.randomUUID(),
      agent_id: 'claude-code',
      provider_id: 'anthropic',
      model_id: 'claude-sonnet-5-5',
      reserved_microusd: 500_000,
      ...turn,
    };
    const columns = Object.keys(row);
    await api.database.query(
      `insert into turns (${columns.join(', ')}) values (${columns.map((_, index) => `$${String(index + 1)}`).join(', ')})`,
      Object.values(row),
    );
  };
  const ago = (minutes: number): Date => new Date(Date.now() - minutes * 60_000);

  beforeAll(async () => {
    await resetTestData(config);
    api = await startApi(config, new ScriptedRunner(), 0, { mode: 'live' }, (builder) => builder.overrideProvider(SandboxLifecycle).useValue(lifecycle));
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const signedIn = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
    if (signedIn === undefined) throw new Error('The administrator could not sign in.');
    admin = signedIn;
    user = await TestUser.signIn(api.url);
    owner = await user.json<{ userId: string; email: string }>('POST', '/session');

    chatA = await newChat(TITLE);
    chatB = await newChat('Another chat');
    await newTurn(chatA, {
      started_at: ago(60),
      finished_at: ago(59),
      input_tokens: 100,
      output_tokens: 50,
      cache_read_tokens: 1000,
      cache_write_tokens: 200,
      usage_cost_microusd: 300,
      reported_cost_microusd: 250,
      charged_microusd: 500_000,
      abandoned_microusd: 500_000,
      first_output_ms: 800,
      sandbox_created: true,
      sandbox_pooled: false,
    });
    // Still running: nothing charged yet, so its reservation is what counts.
    await newTurn(chatA, { status: 'running', started_at: ago(10), sandbox_created: false });
    await newTurn(chatB, { status: 'failed', started_at: ago(2 * 24 * 60), finished_at: ago(2 * 24 * 60 - 1), charged_microusd: 1200, sandbox_created: true, sandbox_pooled: true });
    // A turn whose chat was deleted: it stays a spending record and belongs to no chat.
    await newTurn(null, { started_at: ago(180), finished_at: ago(179), charged_microusd: 700, usage_cost_microusd: 40 });
  });

  afterAll(async () => {
    await api.close();
  });

  it('refuses every new route without a session and to an ordinary user, and does nothing', async () => {
    for (const [method, path] of ROUTES) {
      expect((await fetch(`${api.url}/api${path}`, { method })).status, `${method} ${path} without a session`).toBe(401);
      expect((await user.request(method, path)).status, `${method} ${path} as a user`).toBe(403);
    }
    expect(lifecycle.calls).toEqual([]);
    for (const action of ['sandbox_snapshot', 'sandbox_stop', 'sandbox_delete']) expect(await audits(action)).toEqual([]);
  });

  it('adds up usage per chat, most recently active first, with cache tokens and the three money figures apart', async () => {
    const response = await admin.request('GET', '/admin/usage/chats');
    const text = await response.text();
    const page = JSON.parse(text) as ChatUsagePage;
    expect(page).toMatchObject({ total: 2, limit: 20, offset: 0 });
    expect(page.chats.map((chat) => chat.chatId)).toEqual([chatA, chatB]);
    expect(page.chats[0]).toMatchObject({
      ownerId: owner.userId,
      ownerEmail: owner.email,
      agentId: 'claude-code',
      modelId: 'claude-sonnet-5-5',
      providerId: 'anthropic',
      playground: false,
      turns: 2,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 1000,
      cacheWriteTokens: 200,
      usageCostMicroUsd: 300,
      reportedCostMicroUsd: 250,
      // 500 000 charged + 500 000 for an attempt given up on + the running turn's 500 000 reservation.
      chargedMicroUsd: 1_500_000,
    });
    expect(Date.parse(page.chats[0]?.lastActivityAt ?? '')).toBeGreaterThan(Date.now() - 15 * 60_000);
    expect(page.chats[1]).toMatchObject({ turns: 1, chargedMicroUsd: 1200, usageCostMicroUsd: 0 });
    // Records only: no title, and no field that could hold one.
    expect(text).not.toContain('SECRET-TITLE');
    expect(Object.keys(page.chats[0] ?? {})).not.toContain('title');
  });

  it('pages the per-chat usage within bounds', async () => {
    const second = await admin.json<ChatUsagePage>('GET', '/admin/usage/chats?limit=1&offset=1');
    expect(second).toMatchObject({ total: 2, limit: 1, offset: 1 });
    expect(second.chats.map((chat) => chat.chatId)).toEqual([chatB]);
    expect((await admin.json<ChatUsagePage>('GET', '/admin/usage/chats?offset=2')).chats).toEqual([]);
    for (const query of ['limit=0', 'limit=101', 'offset=-1', 'limit=abc']) {
      expect((await admin.request('GET', `/admin/usage/chats?${query}`)).status, query).toBe(400);
    }
  });

  it('returns one point per day or hour of a fixed window, including those in which nothing ran', async () => {
    const days = await admin.json<SeriesView>('GET', '/admin/series');
    expect(days.window).toBe('days');
    expect(days.points).toHaveLength(14);
    for (const point of days.points) expect(point.bucket).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect([...days.points].sort((a, b) => a.bucket.localeCompare(b.bucket))).toEqual(days.points);
    expect(sum(days.points, (point) => point.turns)).toBe(4);
    expect(sum(days.points, (point) => point.failed)).toBe(1);
    expect(sum(days.points, (point) => point.usageCostMicroUsd)).toBe(340);
    expect(sum(days.points, (point) => point.sandboxNew)).toBe(1);
    expect(sum(days.points, (point) => point.sandboxPooled)).toBe(1);
    expect(sum(days.points, (point) => point.sandboxReused)).toBe(1);
    expect(days.points.filter((point) => point.firstOutputP50 !== null).map((point) => point.firstOutputP50)).toEqual([800]);
    // A day without turns is a point with zeros and no latency, not a missing point.
    expect(days.points.some((point) => point.turns === 0 && point.firstOutputP50 === null && point.activeP50 === null)).toBe(true);

    const hours = await admin.json<SeriesView>('GET', '/admin/series?window=hours');
    expect(hours.points).toHaveLength(24);
    for (const point of hours.points) expect(point.bucket).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:00$/);
    // The turn from two days ago is outside the last 24 hours.
    expect(sum(hours.points, (point) => point.turns)).toBe(3);
    expect(sum(hours.points, (point) => point.failed)).toBe(0);

    expect((await admin.request('GET', '/admin/series?window=weeks')).status).toBe(400);
  });

  it('lists sandboxes without the chat title and says whether workspaces can be saved', async () => {
    lifecycle.items = [
      {
        kind: 'chat',
        sandboxId: 'sbx-1',
        chatId: chatA,
        chatTitle: TITLE,
        ownerId: owner.userId,
        ownerEmail: owner.email,
        providerId: 'anthropic',
        agentId: 'claude-code',
        modelId: 'claude-sonnet-5-5',
        turns: 2,
        usageCostMicroUsd: 340,
        lifecycle: 'running',
        runtimeState: 'Running',
        createdAt: '2026-12-21T09:00:00.000Z',
        lastUsedAt: '2026-12-21T09:30:00.000Z',
        expiresAt: '2026-12-21T10:30:00.000Z',
        activeTurnId: null,
        limits: { cpu: '1', memory: '2Gi' },
        usage: { cpuPercent: 12.5, memoryUsedMiB: 300, memoryTotalMiB: 2048 },
        snapshot: { ...SAVED, reason: 'admin' },
        error: null,
      },
    ];
    const response = await admin.request('GET', '/admin/sandboxes');
    const text = await response.text();
    const view = JSON.parse(text) as { snapshotsAvailable: boolean; sandboxes: Array<Record<string, unknown>> };
    expect(view.snapshotsAvailable).toBe(true);
    expect(view.sandboxes).toHaveLength(1);
    expect(view.sandboxes[0]).toMatchObject({ kind: 'chat', sandboxId: 'sbx-1', chatId: chatA, ownerEmail: owner.email, lifecycle: 'running', agentId: 'claude-code', turns: 2, usageCostMicroUsd: 340, usage: { memoryUsedMiB: 300 } });
    expect(Object.keys(view.sandboxes[0] ?? {})).not.toContain('chatTitle');
    expect(text).not.toContain('SECRET-TITLE');

    lifecycle.snapshotsAvailable = false;
    expect((await admin.json<{ snapshotsAvailable: boolean }>('GET', '/admin/sandboxes')).snapshotsAvailable).toBe(false);
    lifecycle.snapshotsAvailable = true;
  });

  it('saves, stops and deletes a sandbox as the administrator, and records each with ids and an outcome only', async () => {
    await api.database.query(`update chats set sandbox_id = 'sbx-1' where id = $1`, [chatA]);
    lifecycle.calls.length = 0;

    expect(await admin.json('POST', `/admin/sandboxes/${chatA}/snapshot`)).toEqual(SAVED);
    expect(await admin.json('POST', `/admin/sandboxes/${chatA}/stop`)).toEqual(SAVED);
    expect((await admin.request('DELETE', `/admin/sandboxes/${chatA}`)).status).toBe(204);
    expect(lifecycle.calls).toEqual([`save ${chatA} admin`, `stop ${chatA} admin`, `remove ${chatA}`]);

    const ok = { sandboxId: 'sbx-1', outcome: 'ok', version: 3, bytes: 2048, entries: 4 };
    expect(await audits('sandbox_snapshot')).toEqual([{ target: chatA, actor: ADMIN_EMAIL, detail: ok }]);
    expect(await audits('sandbox_stop')).toEqual([{ target: chatA, actor: ADMIN_EMAIL, detail: ok }]);
    expect(await audits('sandbox_delete')).toEqual([{ target: chatA, actor: ADMIN_EMAIL, detail: { sandboxId: 'sbx-1', outcome: 'ok' } }]);
    // The audit log is readable in the control center, and carries nothing a user wrote.
    const log = JSON.stringify(await admin.json('GET', '/admin/audit'));
    expect(log).toContain('sandbox_stop');
    expect(log).not.toContain('SECRET-TITLE');
  });

  it('passes a refusal on with its code, records it, and refuses anything that is not a chat id', async () => {
    lifecycle.calls.length = 0;
    lifecycle.refusal = new ApiError(409, 'turn_in_progress', 'This chat is running a turn. Stop it first.');
    try {
      const refused = await admin.request('POST', `/admin/sandboxes/${chatB}/stop`);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ code: 'turn_in_progress' });
      expect((await audits('sandbox_stop')).at(-1)).toEqual({ target: chatB, actor: ADMIN_EMAIL, detail: { sandboxId: null, outcome: 'turn_in_progress' } });

      lifecycle.refusal = new ApiError(503, 'snapshots_unavailable', 'No object storage is configured, so a workspace cannot be saved.');
      expect((await admin.request('POST', `/admin/sandboxes/${chatB}/snapshot`)).status).toBe(503);
      expect((await audits('sandbox_snapshot')).at(-1)).toMatchObject({ target: chatB, detail: { outcome: 'snapshots_unavailable' } });
    } finally {
      lifecycle.refusal = undefined;
    }

    const before = lifecycle.calls.length;
    const recorded = (await audits('sandbox_delete')).length;
    for (const id of ['not-an-id', "x' or '1'='1", '123']) {
      const response = await admin.request('DELETE', `/admin/sandboxes/${encodeURIComponent(id)}`);
      expect(response.status, id).toBe(404);
      expect(await response.json()).toMatchObject({ code: 'chat_not_found' });
    }
    expect(lifecycle.calls).toHaveLength(before);
    expect(await audits('sandbox_delete')).toHaveLength(recorded);
  });
});
