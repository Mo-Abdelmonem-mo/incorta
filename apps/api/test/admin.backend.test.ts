import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Sessions } from '../src/auth/principal.js';
import { SettingsService } from '../src/settings/settings.service.js';
import { TurnsService } from '../src/turns/turns.service.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, until } from './support/backend.js';
import { ScriptedRunner } from './support/scripted-runner.js';

const ADMIN_EMAIL = 'admin@example.test';
const ADMIN_PASSWORD = 'a synthetic test password';

interface LimitsView {
  limits: { spendLimitMicroUsd: { anthropic: number; openai: number }; reservationMicroUsd: number; maxTurnSeconds: number; maxActiveTurns: number };
  bounds: LimitsView['limits'];
  paused: boolean;
  damaged: string[];
}
interface TurnUsage {
  status: string;
  activeMs: number | null;
  waitingMs: number;
  firstOutputMs: number | null;
  sandboxReadyMs: number | null;
  sandboxCreated: boolean | null;
  inputTokens: number | null;
  usageCostMicroUsd: number | null;
  chargedMicroUsd: number | null;
}

const ADMIN_ROUTES: ReadonlyArray<[method: string, path: string, body?: unknown]> = [
  ['GET', '/admin/overview'],
  ['GET', '/admin/catalog'],
  ['PUT', '/admin/access', { agentId: 'claude-code', modelId: 'claude-sonnet-5-5', enabled: false }],
  ['PUT', '/admin/profiles/fast', { agentId: 'claude-code', modelId: 'claude-sonnet-5-5' }],
  ['GET', '/admin/prompts'],
  ['POST', '/admin/prompts', { body: 'Answer in one line.' }],
  ['PUT', '/admin/prompts/active', { version: null }],
  ['GET', '/admin/limits'],
  ['PUT', '/admin/limits', {}],
  ['PUT', '/admin/pause', { paused: true }],
  ['POST', '/admin/emergency-stop'],
  ['POST', '/admin/turns/00000000-0000-4000-8000-000000000000/stop'],
  ['POST', '/admin/playground', { agentId: 'claude-code', modelId: 'claude-sonnet-5-5' }],
  ['GET', '/admin/playground'],
  ['GET', '/admin/audit'],
];

describe('control center', () => {
  const config = testConfig();
  let api: TestApi;
  let runner: ScriptedRunner;
  let admin: TestUser;
  let user: TestUser;

  const auditActions = async (): Promise<string[]> =>
    (await admin.json<Array<{ action: string }>>('GET', '/admin/audit')).map((record) => record.action);
  const status = async (who: TestUser, chatId: string, text: string): Promise<number> => {
    const response = await who.send(chatId, text);
    await response.text();
    return response.status;
  };

  beforeAll(async () => {
    await resetTestData(config);
    runner = new ScriptedRunner();
    api = await startApi(config, runner);
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const signedIn = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
    if (signedIn === undefined) throw new Error('The administrator could not sign in.');
    admin = signedIn;
    user = await TestUser.signIn(api.url);
  });

  afterEach(() => {
    runner.release();
  });

  afterAll(async () => {
    await api.close();
  });

  it('refuses every control-center route without a session and to an ordinary user, and changes nothing', async () => {
    for (const [method, path, body] of ADMIN_ROUTES) {
      const anonymous = await fetch(`${api.url}/api${path}`, {
        method,
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      });
      expect(anonymous.status, `${method} ${path} without a session`).toBe(401);
      expect((await user.request(method, path, body)).status, `${method} ${path} as a user`).toBe(403);
    }
    const settings = await api.database.query('select 1 from settings');
    const prompts = await api.database.query('select 1 from prompt_versions');
    expect([settings.rowCount, prompts.rowCount]).toEqual([0, 0]);
    // The user still has their own workspace.
    expect((await user.request('GET', '/chats')).status).toBe(200);
  });

  it('signs in with a new session, records failures, and takes the role from the database on every request', async () => {
    expect(await TestUser.signInAs(api.url, ADMIN_EMAIL, 'not the password')).toBeUndefined();
    expect(await TestUser.signInAs(api.url, 'nobody@example.test', ADMIN_PASSWORD)).toBeUndefined();
    expect(await auditActions()).toEqual(expect.arrayContaining(['admin_account_set', 'sign_in', 'sign_in_failed']));

    const second = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
    expect((await second?.request('GET', '/admin/limits'))?.status).toBe(200);
    // Only a hash of the password is stored, and no response or log line carries it.
    const stored = await api.database.query<{ password_hash: string }>('select password_hash from users where email = $1', [ADMIN_EMAIL]);
    expect(stored.rows[0]?.password_hash).toMatch(/^scrypt:/);
    expect(JSON.stringify(await admin.json('GET', '/admin/audit')) + api.logs.join('\n')).not.toContain(ADMIN_PASSWORD);

    await api.database.query(`update users set role = 'user' where email = $1`, [ADMIN_EMAIL]);
    expect((await second?.request('GET', '/admin/limits'))?.status).toBe(403);
    await api.database.query(`update users set role = 'admin' where email = $1`, [ADMIN_EMAIL]);

    expect((await second?.request('POST', '/session/sign-out'))?.status).toBe(204);
    expect((await second?.request('GET', '/admin/limits'))?.status).toBe(401);
    expect((await admin.request('GET', '/admin/limits')).status).toBe(200);
  });

  it('refuses a sign-in from another origin', async () => {
    const response = await fetch(`${api.url}/api/session/sign-in`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:8080' },
      body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
    });
    expect(response.status).toBe(403);
    // Nor may another page create accounts.
    const created = await fetch(`${api.url}/api/session`, { method: 'POST', headers: { origin: 'http://127.0.0.1:8080' } });
    expect(created.status).toBe(403);
  });

  it('stops offering a disabled agent and model pair, and still prices turns that already ran with it', async () => {
    const chat = await user.createChat('claude-code', 'claude-haiku-5-5');
    expect(await status(user, chat.id, 'usage:1000:1000')).toBe(200);

    await admin.json('PUT', '/admin/access', { agentId: 'claude-code', modelId: 'claude-haiku-5-5', enabled: false });
    const offered = await user.json<Array<{ id: string; models: Array<{ id: string }> }>>('GET', '/agents');
    expect(offered.find((agent) => agent.id === 'claude-code')?.models.map((model) => model.id)).toEqual(['claude-sonnet-5-5']);
    expect(offered.find((agent) => agent.id === 'opencode')?.models.map((model) => model.id)).toContain('claude-haiku-5-5');
    expect((await user.request('POST', '/chats', { agentId: 'claude-code', modelId: 'claude-haiku-5-5' })).status).toBe(422);
    const refused = await user.send(chat.id, 'again');
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'selection_unavailable' });
    expect((await user.json<Array<{ id: string }>>('GET', '/agents/profiles')).map((profile) => profile.id)).not.toContain('fast');

    const [usage] = await user.json<TurnUsage[]>('GET', `/chats/${chat.id}/turns`);
    expect(usage).toMatchObject({ status: 'completed', inputTokens: 1000, usageCostMicroUsd: 3000 });

    await admin.json('PUT', '/admin/access', { agentId: 'claude-code', modelId: 'claude-haiku-5-5', enabled: true });
    expect(await status(user, chat.id, 'again')).toBe(200);
    expect((await admin.request('PUT', '/admin/access', { agentId: 'claude-code', modelId: 'gpt-5.6-sol', enabled: true })).status).toBe(422);
  });

  it('lets an administrator tighten limits but never loosen them past the host configuration', async () => {
    const { limits, bounds } = await admin.json<LimitsView>('GET', '/admin/limits');
    expect(limits).toEqual(bounds);
    for (const looser of [
      { ...limits, spendLimitMicroUsd: { ...limits.spendLimitMicroUsd, openai: 1 } },
      { ...limits, spendLimitMicroUsd: { ...limits.spendLimitMicroUsd, anthropic: bounds.spendLimitMicroUsd.anthropic + 1 } },
      { ...limits, reservationMicroUsd: bounds.reservationMicroUsd - 1 },
      { ...limits, maxTurnSeconds: bounds.maxTurnSeconds + 1 },
      { ...limits, maxActiveTurns: bounds.maxActiveTurns + 1 },
    ]) {
      expect((await admin.request('PUT', '/admin/limits', looser)).status).toBe(422);
    }

    const spent = await api.database.query<{ spent: number }>(
      `select coalesce(sum(coalesce(charged_microusd, reserved_microusd)), 0)::float8 as spent from turns where provider_id = 'anthropic'`,
    );
    // Room for exactly one more reservation.
    const tightened = { ...limits, spendLimitMicroUsd: { ...limits.spendLimitMicroUsd, anthropic: (spent.rows[0]?.spent ?? 0) + limits.reservationMicroUsd } };
    await admin.json('PUT', '/admin/limits', tightened);
    const chat = await user.createChat();
    expect(await status(user, chat.id, 'one')).toBe(200);
    const refused = await user.send(chat.id, 'two');
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'spend_limit_reached' });

    await admin.json('PUT', '/admin/limits', limits);
    expect(await status(user, chat.id, 'three')).toBe(200);
    expect(await auditActions()).toContain('limits_changed');
  });

  it('stops every running turn in an emergency and keeps new turns paused until resumed', async () => {
    const [first, second] = await Promise.all([user.createChat(), user.createChat()]);
    const streams = await Promise.all([user.send(first.id, 'hold'), user.send(second.id, 'hold')]);
    await until(() => runner.holding >= 2);

    expect(await admin.json('POST', '/admin/emergency-stop')).toEqual({ stopped: 2 });
    for (const stream of streams) expect((await readStream(stream)).at(-1)?.type).toBe('abort');
    const stopped = await api.database.query<{ status: string; error_code: string; charged_microusd: string }>(
      'select status, error_code, charged_microusd from turns where chat_id = any($1::uuid[])',
      [[first.id, second.id]],
    );
    expect(stopped.rows).toEqual(Array(2).fill({ status: 'cancelled', error_code: 'stopped_by_admin', charged_microusd: '500000' }));

    const paused = await user.send(first.id, 'more');
    expect(paused.status).toBe(503);
    expect(await paused.json()).toMatchObject({ code: 'turns_paused' });
    expect((await admin.json<LimitsView>('GET', '/admin/limits')).paused).toBe(true);

    await admin.json('PUT', '/admin/pause', { paused: false });
    expect(await status(user, first.id, 'more')).toBe(200);
    expect(await auditActions()).toEqual(expect.arrayContaining(['emergency_stop', 'new_turns_paused', 'new_turns_resumed']));
  });

  it('stops running turns in an emergency even when the pause cannot be saved and an agent ignores the stop', async () => {
    const [stuck, held] = await Promise.all([user.createChat(), user.createChat()]);
    const holding = runner.holding;
    const streams = await Promise.all([user.send(stuck.id, 'stuck'), user.send(held.id, 'hold')]);
    await until(() => runner.holding >= holding + 2);
    const sandbox = await api.database.query<{ sandbox_id: string }>('select sandbox_id from chats where id = $1', [stuck.id]);
    const pause = vi.spyOn(api.app.get(SettingsService), 'setPaused').mockRejectedValueOnce(new Error('the database is away'));
    try {
      const response = await admin.request('POST', '/admin/emergency-stop');
      expect([response.status, ((await response.json()) as { code: string }).code]).toEqual([503, 'pause_not_saved']);
    } finally {
      pause.mockRestore();
    }
    for (const stream of streams) await stream.body?.cancel();
    const stopped = await api.database.query<{ status: string; error_code: string }>(
      'select status, error_code from turns where chat_id = any($1::uuid[])',
      [[stuck.id, held.id]],
    );
    expect(stopped.rows).toEqual(Array(2).fill({ status: 'cancelled', error_code: 'stopped_by_admin' }));
    // The agent that never answered the stop lost its sandbox, and with it any credential rule.
    expect(runner.destroyed).toContain(sandbox.rows[0]?.sandbox_id);
    expect((await admin.json<LimitsView>('GET', '/admin/limits')).paused).toBe(false);
  }, 40_000);

  it('stops a turn that was being admitted while an emergency stop ran, before it reaches an agent', async () => {
    const chat = await user.createChat();
    const settings = api.app.get(SettingsService);
    const turns = api.app.get(TurnsService);
    const read = settings.read.bind(settings);
    const holding = runner.holding;
    // The stop runs while the turn is inside its admission: it is not yet in the list of running turns.
    const during = vi.spyOn(settings, 'read').mockImplementationOnce(async (client) => {
      expect(await turns.stopAll()).toBe(0);
      return read(client);
    });
    try {
      const stream = await user.send(chat.id, 'hold');
      expect(stream.status).toBe(200);
      expect((await readStream(stream)).at(-1)?.type).toBe('abort');
    } finally {
      during.mockRestore();
    }
    const stopped = await api.database.query<{ status: string; error_code: string }>('select status, error_code from turns where chat_id = $1', [chat.id]);
    expect(stopped.rows).toEqual([{ status: 'cancelled', error_code: 'stopped_by_admin' }]);
    expect(runner.holding).toBe(holding);
  });

  it('starts no turn while a stored limit, pause or model switch cannot be read, and says which', async () => {
    const chat = await user.createChat();
    const bounds = (await admin.json<LimitsView>('GET', '/admin/limits')).bounds;
    await admin.json('PUT', '/admin/limits', bounds);
    await admin.json('PUT', '/admin/pause', { paused: false });
    const store = (key: string, value: string) =>
      api.database.query(
        `insert into settings (key, value) values ($1, $2::jsonb) on conflict (key) do update set value = excluded.value`,
        [key, value],
      );
    for (const [key, broken] of [['limits', '{"maxActiveTurns":"many"}'], ['paused', '"no"'], ['disabled_pairs', '{}']] as const) {
      const before = await api.database.query<{ value: unknown }>('select value from settings where key = $1', [key]);
      await store(key, broken);
      expect((await admin.json<LimitsView>('GET', '/admin/limits')).damaged).toEqual([key]);
      const refused = await user.send(chat.id, 'hello');
      expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([503, 'settings_unreadable']);
      if (before.rows[0] === undefined) await api.database.query('delete from settings where key = $1', [key]);
      else await store(key, JSON.stringify(before.rows[0].value));
    }
    // An unreadable list of switched-off models counts as all of them: switching one back on
    // repairs the list without bringing back the others.
    const pairs = await api.database.query<{ value: unknown }>(`select value from settings where key = 'disabled_pairs'`);
    await store('disabled_pairs', '{}');
    await admin.json('PUT', '/admin/access', { agentId: 'opencode', modelId: 'gpt-5.4-mini', enabled: true });
    const offered = await user.json<Array<{ id: string; models: Array<{ id: string }> }>>('GET', '/agents');
    expect(offered.flatMap((agent) => agent.models.map((model) => `${agent.id}/${model.id}`))).toEqual(['opencode/gpt-5.4-mini']);
    await store('disabled_pairs', JSON.stringify(pairs.rows[0]?.value ?? []));
    // Saving the setting again is the repair.
    await store('limits', '[]');
    await admin.json('PUT', '/admin/limits', bounds);
    expect((await admin.json<LimitsView>('GET', '/admin/limits')).damaged).toEqual([]);
    expect(await status(user, chat.id, 'hello')).toBe(200);
  });

  it('stops one turn of another account, and reports a turn that is not running', async () => {
    const chat = await user.createChat();
    const holding = runner.holding;
    const stream = await user.send(chat.id, 'hold');
    await until(() => runner.holding > holding);
    const active = await admin.json<{ activeTurns: Array<{ id: string; chatId: string }> }>('GET', '/admin/overview');
    const turnId = active.activeTurns.find((turn) => turn.chatId === chat.id)?.id ?? '';

    expect((await admin.request('POST', `/admin/turns/${turnId}/stop`)).status).toBe(204);
    expect((await readStream(stream)).at(-1)?.type).toBe('abort');
    expect((await admin.request('POST', `/admin/turns/${turnId}/stop`)).status).toBe(404);
  });

  it('versions the added instructions: a new version waits until activated, and an older one can be restored', async () => {
    const chat = await user.createChat();
    const instructionsOf = async (text: string): Promise<string | undefined> => {
      expect(await status(user, chat.id, text)).toBe(200);
      return runner.runs.at(-1)?.instructions;
    };
    const first = await admin.json<{ version: number }>('POST', '/admin/prompts', { body: 'Version one.', note: 'first' });
    const second = await admin.json<{ version: number }>('POST', '/admin/prompts', { body: 'Version two.' });
    expect(await instructionsOf('a')).toBeUndefined();

    await admin.json('PUT', '/admin/prompts/active', { version: second.version });
    expect(await instructionsOf('b')).toBe('Version two.');
    await admin.json('PUT', '/admin/prompts/active', { version: first.version });
    expect(await instructionsOf('c')).toBe('Version one.');
    expect((await admin.request('PUT', '/admin/prompts/active', { version: 9999 })).status).toBe(404);

    // A playground chat can be started from a profile, and only from one for that agent and model.
    const profiles = (await admin.json<{ profiles: Record<string, { agentId: string; modelId: string }> }>('GET', '/admin/catalog')).profiles;
    const { agentId, modelId } = profiles['fast'] ?? { agentId: '', modelId: '' };
    expect(await admin.json('POST', '/admin/playground', { agentId, modelId, profileId: 'fast' })).toMatchObject({ kind: 'playground', profileId: 'fast', agentId, modelId });
    const mismatch = await admin.request('POST', '/admin/playground', { agentId: 'claude-code', modelId: 'claude-opus-5-5', profileId: 'fast' });
    expect(mismatch.status).toBe(422);

    // A playground chat tries a version without making it the active one.
    const playground = await admin.json<{ id: string; kind: string }>('POST', '/admin/playground', {
      agentId: 'claude-code',
      modelId: 'claude-sonnet-5-5',
      promptVersion: second.version,
    });
    expect(playground.kind).toBe('playground');
    expect(await status(admin, playground.id, 'try')).toBe(200);
    expect(runner.runs.at(-1)?.instructions).toBe('Version two.');
    expect(await instructionsOf('d')).toBe('Version one.');
    expect(await admin.json('GET', '/chats')).toEqual([]);
    expect((await user.request('GET', `/chats/${playground.id}`)).status).toBe(404);
    expect(await admin.json('GET', '/admin/playground')).toMatchObject([{ chatId: playground.id, promptVersion: second.version, playground: true }]);

    await admin.json('PUT', '/admin/prompts/active', { version: null });
    expect(await instructionsOf('e')).toBeUndefined();
    const { versions } = await admin.json<{ versions: Array<{ version: number; body: string }> }>('GET', '/admin/prompts');
    expect(versions.map((version) => version.body)).toEqual(['Version two.', 'Version one.']);
    const used = await api.database.query<{ prompt_version: number | null }>(
      'select prompt_version from turns where chat_id = $1 order by started_at',
      [chat.id],
    );
    expect(used.rows.map((row) => row.prompt_version)).toEqual([null, second.version, first.version, first.version, null]);
  });

  it('measures waiting apart from working time and shows a user only their own usage', async () => {
    const chat = await user.createChat();
    const stream = await user.send(chat.id, 'ask');
    const opened = async (): Promise<{ activeTurn: { id: string; status: string; pendingQuestion: { toolCallId: string } | null } | null }> =>
      user.json('GET', `/chats/${chat.id}`);
    await until(async () => (await opened()).activeTurn?.status === 'awaiting_answer');
    await new Promise((resolve) => setTimeout(resolve, 400));
    const { activeTurn } = await opened();
    await user.json('GET', `/chats/${chat.id}/turns`);
    const answered = await user.request('POST', `/chats/${chat.id}/turns/${activeTurn?.id ?? ''}/answer`, {
      toolCallId: activeTurn?.pendingQuestion?.toolCallId,
      output: 'blue',
    });
    expect(answered.status).toBe(204);
    await readStream(stream);

    const [usage] = await user.json<TurnUsage[]>('GET', `/chats/${chat.id}/turns`);
    expect(usage).toMatchObject({ status: 'completed', sandboxCreated: true, inputTokens: 1000, chargedMicroUsd: 500_000 });
    expect(usage?.waitingMs).toBeGreaterThanOrEqual(400);
    expect(usage?.activeMs).toBeLessThan(usage?.waitingMs ?? 0);
    expect(usage?.firstOutputMs).toBeGreaterThanOrEqual(usage?.waitingMs ?? Infinity);
    expect(usage?.sandboxReadyMs).toBeGreaterThanOrEqual(0);

    const other = await TestUser.signIn(api.url);
    expect((await other.request('GET', `/chats/${chat.id}/turns`)).status).toBe(404);
  });

  it('reports usage, the three money figures and latency without any message content', async () => {
    const overview = await admin.request('GET', '/admin/overview?days=1');
    const text = await overview.text();
    const body = JSON.parse(text) as {
      totals: { turns: number; completed: number; cancelled: number; inputTokens: number; usageCostMicroUsd: number; chargedMicroUsd: number };
      latency: { firstOutputP50: number | null; sandboxColdP50: number | null; activeP50: number | null };
      byModel: Array<{ agentId: string; modelId: string; turns: number }>;
      providers: Array<{ id: string; limitMicroUsd: number; chargedMicroUsd: number }>;
      recentTurns: unknown[];
    };
    expect(body.totals.turns).toBeGreaterThan(10);
    // Two from each of the first two emergency stops above, one admitted during a third, and one stopped singly.
    expect(body.totals.cancelled).toBe(6);
    expect(body.totals.chargedMicroUsd).toBeGreaterThan(body.totals.usageCostMicroUsd);
    expect(body.latency.firstOutputP50).not.toBeNull();
    expect(body.latency.sandboxColdP50).not.toBeNull();
    expect(body.byModel.map((row) => `${row.agentId}/${row.modelId}`)).toContain('claude-code/claude-haiku-5-5');
    expect(body.providers.find((provider) => provider.id === 'anthropic')).toMatchObject({ limitMicroUsd: 500_000_000, chargedMicroUsd: body.totals.chargedMicroUsd });
    expect(body.recentTurns.length).toBeGreaterThan(0);
    for (const said of ['Version one.', 'answer=', 'turn 1:', 'before ']) expect(text).not.toContain(said);

    const catalog = await admin.request('GET', '/admin/catalog');
    const catalogText = await catalog.text();
    expect(JSON.parse(catalogText)).toMatchObject({
      providers: [
        { id: 'anthropic', credentialReference: 'ANTHROPIC_API_KEY', credentialPresent: true, broker: { host: 'api.anthropic.com', paths: ['/v1/messages'] } },
        { id: 'openai', credentialReference: 'OPENAI_API_KEY', credentialPresent: false },
      ],
    });
    expect(catalogText + text).not.toContain(config.providers.anthropic.apiKey);
  });
});

describe('the session cookie', () => {
  const cookieOf = async (config: ReturnType<typeof testConfig>, origin: string): Promise<{ status: number; cookie: string }> => {
    await resetTestData(config);
    const api = await startApi(config, new ScriptedRunner());
    try {
      await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
      const response = await fetch(`${api.url}/api/session/sign-in`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
      });
      return { status: response.status, cookie: response.headers.getSetCookie()[0] ?? '' };
    } finally {
      await api.close();
    }
  };

  it('is HttpOnly and SameSite=Strict, and Secure whenever the app is served over HTTPS', async () => {
    const local = await cookieOf(testConfig(), 'http://localhost:5173');
    expect(local.cookie).toMatch(/^incorta_session=[\w-]{43}; Max-Age=\d+; Path=\/api; Expires=[^;]+; HttpOnly; SameSite=Strict$/);

    const hosted = testConfig({ WEB_ORIGIN: 'https://workspace.example.test' });
    const secure = await cookieOf(hosted, 'https://workspace.example.test');
    // The prefix makes a browser take the cookie from this host alone. It needs `Path=/` and no Domain.
    expect(secure.cookie).toMatch(/^__Host-incorta_session=[\w-]{43}; Max-Age=\d+; Path=\/; Expires=[^;]+; HttpOnly; Secure; SameSite=Strict$/);
    // A hosted deployment accepts its HTTPS origin only: not the local one, and not plain HTTP.
    for (const origin of ['http://localhost:5173', 'http://workspace.example.test']) {
      expect(await cookieOf(hosted, origin)).toEqual({ status: 403, cookie: '' });
    }
  });
});

describe('limits on requests and on waiting', () => {
  let api: TestApi;

  afterEach(async () => {
    await api.close();
  });

  it('limits sign-in attempts and turn starts', async () => {
    const config = testConfig({ RATE_LIMIT_TURNS_PER_MINUTE: '2', RATE_LIMIT_SIGN_INS_PER_QUARTER_HOUR: '3' });
    await resetTestData(config);
    api = await startApi(config, new ScriptedRunner());
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);

    const user = await TestUser.signIn(api.url);
    const chat = await user.createChat();
    const sends: number[] = [];
    for (const text of ['one', 'two', 'three']) {
      const response = await user.send(chat.id, text);
      await response.text();
      sends.push(response.status);
    }
    expect(sends).toEqual([200, 200, 429]);

    // Successful sign-ins do not use up the account's attempts.
    for (let attempt = 0; attempt < 2; attempt += 1) expect(await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD)).toBeDefined();
    const attempts: Array<TestUser | undefined> = [];
    for (let attempt = 0; attempt < 4; attempt += 1) attempts.push(await TestUser.signInAs(api.url, ADMIN_EMAIL, 'a wrong password'));
    // The right password is refused too once the account's attempts are used up.
    expect(await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD)).toBeUndefined();
    const failures = await api.database.query(`select 1 from audit_log where action = 'sign_in_failed'`);
    expect(failures.rowCount).toBe(3);
  });

  it('does not count a wait for an answer against the turn deadline, and ends a wait that lasts too long', async () => {
    const config = testConfig({ MAX_TURN_SECONDS: '1', QUESTION_WAIT_SECONDS: '3' });
    await resetTestData(config);
    const runner = new ScriptedRunner();
    api = await startApi(config, runner);
    const user = await TestUser.signIn(api.url);
    const waiting = async (chatId: string): Promise<{ id: string; pendingQuestion: { toolCallId: string } | null } | null> => {
      const { activeTurn } = await user.json<{ activeTurn: { id: string; status: string; pendingQuestion: { toolCallId: string } | null } | null }>('GET', `/chats/${chatId}`);
      return activeTurn?.status === 'awaiting_answer' ? activeTurn : null;
    };

    const answered = await user.createChat();
    const stream = await user.send(answered.id, 'ask');
    await until(async () => (await waiting(answered.id)) !== null);
    // Longer than the whole turn may work for.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const turn = await waiting(answered.id);
    await user.request('POST', `/chats/${answered.id}/turns/${turn?.id ?? ''}/answer`, { toolCallId: turn?.pendingQuestion?.toolCallId, output: 'late but fine' });
    expect((await readStream(stream)).at(-1)?.type).toBe('finish');

    const ignored = await user.createChat();
    const unanswered = await readStream(await user.send(ignored.id, 'ask'));
    expect(unanswered.at(-1)).toMatchObject({ type: 'error', errorText: expect.stringContaining('not answered in time') as string });
    const rows = await api.database.query<{ status: string; error_code: string | null }>(
      'select status, error_code from turns order by started_at',
    );
    expect(rows.rows).toEqual([
      { status: 'completed', error_code: null },
      { status: 'failed', error_code: 'answer_timeout' },
    ]);
  });
});
