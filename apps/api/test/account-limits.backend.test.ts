import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Sessions } from '../src/auth/principal.js';
import { Availability } from '../src/turns/availability.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, until } from './support/backend.js';
import { ScriptedRunner } from './support/scripted-runner.js';

const ADMIN_EMAIL = 'limits-admin@example.test';
const ADMIN_PASSWORD = 'a synthetic test password';
const SONNET = 'claude-sonnet-5-5';
const CLAUDE_HAIKU = { agentId: 'claude-code', modelId: 'claude-haiku-5-5' };
const NO_ID = '00000000-0000-4000-8000-000000000000';

interface Account {
  id: string;
  email: string;
  role: string;
  chargedMicroUsd: number;
  spendLimitMicroUsd: number | null;
}
interface Me {
  userId: string;
  role: string;
  email: string;
}
interface TurnRow {
  status: string;
  abandoned: string;
}
interface LimitsView {
  limits: { spendLimitMicroUsd: { anthropic: number; openai: number }; reservationMicroUsd: number; maxTurnSeconds: number; maxActiveTurns: number };
}
interface RoutingView {
  routes: { chat: Record<string, unknown> };
  availability: Array<{ key: string }>;
}

/**
 * An account's own spending limit, against the real database and Redis with a scripted agent.
 * Every test signs in accounts of its own, so each account's total starts at nothing; the
 * provider limit (500 USD) is far away unless a test tightens it.
 */
describe('spending limits per account', () => {
  const config = testConfig({ MAX_ACTIVE_TURNS: '10', MAX_ACTIVE_TURNS_PER_USER: '10' });
  const reservation = config.turns.reservationMicroUsd;
  let api: TestApi;
  let runner: ScriptedRunner;
  let admin: TestUser;

  const me = (who: TestUser): Promise<Me> => who.json('POST', '/session');
  const setLimit = (who: TestUser, userId: string, limitMicroUsd: number | null): Promise<Response> =>
    who.request('PUT', `/admin/users/${userId}/spend-limit`, { limitMicroUsd });
  /** Sets the limit as the administrator and fails the test if that is refused. */
  const limit = async (userId: string, limitMicroUsd: number | null): Promise<void> => {
    expect((await setLimit(admin, userId, limitMicroUsd)).status).toBe(204);
  };
  const account = async (userId: string): Promise<Account> => {
    const found = (await admin.json<{ users: Account[] }>('GET', '/admin/users')).users.find((user) => user.id === userId);
    if (found === undefined) throw new Error('The account is not listed.');
    return found;
  };
  const refusal = async (response: Response): Promise<[number, string]> => [response.status, ((await response.json()) as { code: string }).code];
  const turnsOf = async (chatId: string): Promise<TurnRow[]> =>
    (await api.database.query<TurnRow>('select status, abandoned_microusd as abandoned from turns where chat_id = $1 order by started_at', [chatId])).rows;
  /** Sends a message, reads the stream to its end and returns the turn as recorded. */
  const run = async (who: TestUser, chatId: string, text: string): Promise<TurnRow> => {
    const response = await who.send(chatId, text);
    if (response.status !== 200) throw new Error(`The turn was refused: ${response.status} ${await response.text()}`);
    await readStream(response);
    await until(async () => (await turnsOf(chatId)).at(-1)?.status !== 'running');
    const last = (await turnsOf(chatId)).at(-1);
    if (last === undefined) throw new Error('The chat has no turn.');
    return last;
  };
  /** What admission counts for the account: charges, running reservations and attempts given up. */
  const counted = async (userId: string): Promise<number> =>
    Number((await api.database.query<{ total: string }>(
      'select coalesce(sum(coalesce(charged_microusd, reserved_microusd) + abandoned_microusd), 0) as total from turns where owner_id = $1',
      [userId],
    )).rows[0]?.total);

  beforeAll(async () => {
    await resetTestData(config);
    runner = new ScriptedRunner();
    api = await startApi(config, runner);
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const signedIn = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
    if (signedIn === undefined) throw new Error('The administrator could not sign in.');
    admin = signedIn;
  });

  afterEach(() => {
    runner.release();
  });

  afterAll(async () => {
    await api.close();
  });

  it('refuses the turn that would pass the limit, counting turns that are still running, and leaves another account alone', async () => {
    const [user, other] = await Promise.all([TestUser.signIn(api.url), TestUser.signIn(api.url)]);
    const { userId } = await me(user);
    // Room for two reservations of 0.50, not for a third.
    await limit(userId, 1_200_000);
    const [a, b, c, d] = await Promise.all([user.createChat(), user.createChat(), user.createChat(), other.createChat()]);
    const holding = runner.holding;
    const first = await user.send(a.id, 'hold');
    const second = await user.send(b.id, 'hold');
    await until(() => runner.holding === holding + 2);
    const third = await user.send(c.id, 'hello');
    expect(third.status).toBe(403);
    const body = await third.text();
    expect(JSON.parse(body)).toMatchObject({ code: 'account_spend_limit_reached' });
    // The account is told that it is limited, not where the limit is or how much is counted.
    expect(body).not.toMatch(/\d/);
    expect(await turnsOf(c.id)).toEqual([]);
    expect((await api.database.query('select 1 from messages where chat_id = $1', [c.id])).rowCount).toBe(0);

    // The limit is the first account's alone.
    expect((await run(other, d.id, 'hello')).status).toBe('completed');

    // Finishing does not free the reservations: each turn stays charged what it reserved.
    runner.release();
    await Promise.all([readStream(first), readStream(second)]);
    await until(async () => (await turnsOf(a.id))[0]?.status === 'completed' && (await turnsOf(b.id))[0]?.status === 'completed');
    expect(await refusal(await user.send(c.id, 'hello'))).toEqual([403, 'account_spend_limit_reached']);
    expect(await account(userId)).toMatchObject({ chargedMicroUsd: 2 * reservation, spendLimitMicroUsd: 1_200_000 });
  });

  it('lets the account go on once the limit is raised or removed, and allows nothing at zero', async () => {
    const user = await TestUser.signIn(api.url);
    const { userId } = await me(user);
    const chat = await user.createChat();
    await limit(userId, 0);
    expect(await refusal(await user.send(chat.id, 'hello'))).toEqual([403, 'account_spend_limit_reached']);

    // Exactly one reservation fits: the limit is reached, not passed.
    await limit(userId, reservation);
    expect((await run(user, chat.id, 'one')).status).toBe('completed');
    expect(await refusal(await user.send(chat.id, 'two'))).toEqual([403, 'account_spend_limit_reached']);

    await limit(userId, 2 * reservation);
    expect((await run(user, chat.id, 'two')).status).toBe('completed');
    expect(await refusal(await user.send(chat.id, 'three'))).toEqual([403, 'account_spend_limit_reached']);

    await limit(userId, null);
    expect((await account(userId)).spendLimitMicroUsd).toBeNull();
    expect((await run(user, chat.id, 'three')).status).toBe('completed');
    expect((await run(user, chat.id, 'four')).status).toBe('completed');
  });

  it('grants exactly as many simultaneous starts as the limit holds', async () => {
    const user = await TestUser.signIn(api.url);
    const { userId } = await me(user);
    await limit(userId, 1_200_000);
    const chats = await Promise.all(Array.from({ length: 6 }, () => user.createChat()));
    const holding = runner.holding;
    const responses = await Promise.all(chats.map((chat) => user.send(chat.id, 'hold')));
    expect(responses.map((response) => response.status).sort()).toEqual([200, 200, 403, 403, 403, 403]);
    await until(() => runner.holding === holding + 2);
    expect(await counted(userId)).toBe(2 * reservation);
    for (const response of responses.filter((each) => each.status === 403)) {
      expect(await response.json()).toMatchObject({ code: 'account_spend_limit_reached' });
    }
    runner.release();
    await Promise.all(responses.filter((each) => each.status === 200).map((response) => readStream(response)));
  });

  it('never lets an account past the provider limit: a higher account limit is stored and changes nothing', async () => {
    const user = await TestUser.signIn(api.url);
    const { userId } = await me(user);
    const chat = await user.createChat();
    const { limits } = await admin.json<LimitsView>('GET', '/admin/limits');
    const spent = Number((await api.database.query<{ total: string }>(
      `select coalesce(sum(coalesce(charged_microusd, reserved_microusd) + abandoned_microusd), 0) as total from turns where provider_id = 'anthropic'`,
    )).rows[0]?.total);
    try {
      // The provider has room for one more reservation; the account is allowed far more than the host's 500 USD.
      await admin.json('PUT', '/admin/limits', { ...limits, spendLimitMicroUsd: { ...limits.spendLimitMicroUsd, anthropic: spent + reservation } });
      await limit(userId, 100_000_000_000);
      expect((await account(userId)).spendLimitMicroUsd).toBe(100_000_000_000);
      expect((await run(user, chat.id, 'one')).status).toBe('completed');
      expect(await refusal(await user.send(chat.id, 'two'))).toEqual([403, 'spend_limit_reached']);
      // Without a limit of its own the account is held by the provider limit just the same.
      await limit(userId, null);
      expect(await refusal(await user.send(chat.id, 'two'))).toEqual([403, 'spend_limit_reached']);
    } finally {
      await admin.json('PUT', '/admin/limits', limits);
    }
    // With room at the provider again, a lower account limit is the one that holds.
    await limit(userId, reservation);
    expect(await refusal(await user.send(chat.id, 'two'))).toEqual([403, 'account_spend_limit_reached']);
  });

  it('starts no turn for an account whose limit cannot be read, until an administrator saves it again', async () => {
    const [user, other] = await Promise.all([TestUser.signIn(api.url), TestUser.signIn(api.url)]);
    const { userId } = await me(user);
    const [chat, elsewhere] = await Promise.all([user.createChat(), other.createChat()]);
    // A whole number the database holds and this process cannot represent exactly.
    await api.database.query('update users set spend_limit_microusd = 9007199254740993 where id = $1', [userId]);
    const runs = runner.runs.length;
    expect(await refusal(await user.send(chat.id, 'hello'))).toEqual([503, 'account_limit_unreadable']);
    expect(await turnsOf(chat.id)).toEqual([]);
    expect(runner.runs).toHaveLength(runs);
    // Only that account is held.
    expect((await run(other, elsewhere.id, 'hello')).status).toBe('completed');

    await limit(userId, 1_000_000);
    expect((await run(user, chat.id, 'hello')).status).toBe('completed');
  });

  it('is set by administrators only, and is not shown to the account it limits', async () => {
    const [user, other] = await Promise.all([TestUser.signIn(api.url), TestUser.signIn(api.url)]);
    const [own, theirs] = await Promise.all([me(user), me(other)]);
    await limit(own.userId, 3_000_000);

    const anonymous = await fetch(`${api.url}/api/admin/users/${own.userId}/spend-limit`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ limitMicroUsd: null }),
    });
    expect(anonymous.status).toBe(401);
    for (const target of [own.userId, theirs.userId]) {
      expect((await setLimit(user, target, null)).status).toBe(403);
      expect((await setLimit(user, target, 900_000_000)).status).toBe(403);
    }
    // The one route that returns limits is the administrators' list of accounts.
    expect((await user.request('GET', '/admin/users')).status).toBe(403);
    // What the account can read about itself carries no limit.
    const session = await user.json<Record<string, unknown>>('POST', '/session');
    expect(session).toMatchObject({ userId: own.userId, role: 'user' });
    expect(JSON.stringify(session)).not.toMatch(/limit|3000000/i);
    expect((await account(own.userId)).spendLimitMicroUsd).toBe(3_000_000);
    expect((await account(theirs.userId)).spendLimitMicroUsd).toBeNull();

    // An administrator's request is checked too: a whole amount of zero or more, or null, for an account that exists.
    for (const body of [{}, { limitMicroUsd: -1 }, { limitMicroUsd: 0.5 }, { limitMicroUsd: '5' }, { limitMicroUsd: 2 ** 60 }, { limit: null }]) {
      expect((await admin.request('PUT', `/admin/users/${own.userId}/spend-limit`, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await setLimit(admin, NO_ID, 1)).status).toBe(404);
    expect((await setLimit(admin, 'not-an-id', 1)).status).toBe(404);
    expect((await account(own.userId)).spendLimitMicroUsd).toBe(3_000_000);
  });

  it('records who changed which account, with the old and the new limit', async () => {
    const user = await TestUser.signIn(api.url);
    const { userId, email } = await me(user);
    await limit(userId, 2_000_000);
    await limit(userId, 3_500_000);
    await limit(userId, null);
    // A refused change leaves no record.
    expect((await setLimit(admin, userId, -1)).status).toBe(400);

    const rows = await api.database.query<{ actor: string; detail: unknown }>(
      `select users.email as actor, audit_log.detail from audit_log join users on users.id = audit_log.actor_id
       where audit_log.action = 'user_spend_limit_changed' and audit_log.target = $1 order by audit_log.id`,
      [email],
    );
    expect(rows.rows).toEqual([
      { actor: ADMIN_EMAIL, detail: { previousMicroUsd: null, limitMicroUsd: 2_000_000 } },
      { actor: ADMIN_EMAIL, detail: { previousMicroUsd: 2_000_000, limitMicroUsd: 3_500_000 } },
      { actor: ADMIN_EMAIL, detail: { previousMicroUsd: 3_500_000, limitMicroUsd: null } },
    ]);
    const shown = await admin.json<Array<{ action: string; target: string | null; actorEmail: string | null }>>('GET', '/admin/audit?limit=200');
    expect(shown.filter((record) => record.action === 'user_spend_limit_changed' && record.target === email)).toHaveLength(3);
  });

  it('counts every attempt of a turn: a fallback or a retry the account has no room for is not made', async () => {
    const routing = await admin.json<RoutingView>('GET', '/admin/routing');
    const setRoute = (changes: Record<string, unknown>): Promise<unknown> => admin.json('PUT', '/admin/routing/routes/chat', { ...routing.routes.chat, ...changes });
    try {
      // The breaker stays closed, so only the limits decide what is tried.
      await admin.json('PUT', '/admin/routing/breaker', { failureThreshold: 10, cooldownSeconds: 60 });
      await setRoute({ fallbacks: [CLAUDE_HAIKU] });

      // Room for one reservation: the turn starts, its fallback attempt is not made.
      const tight = await TestUser.signIn(api.url);
      const tightId = (await me(tight)).userId;
      await limit(tightId, reservation);
      const tightChat = await tight.createChat();
      let runs = runner.runs.length;
      expect(await run(tight, tightChat.id, `down:${SONNET}`)).toEqual({ status: 'failed', abandoned: '0' });
      expect(runner.runs).toHaveLength(runs + 1);
      expect(await counted(tightId)).toBe(reservation);
      expect(await refusal(await tight.send(tightChat.id, 'hello'))).toEqual([403, 'account_spend_limit_reached']);

      // Room for two: the fallback runs, and both reservations count against the account.
      const roomy = await TestUser.signIn(api.url);
      const roomyId = (await me(roomy)).userId;
      await limit(roomyId, 2 * reservation);
      const roomyChat = await roomy.createChat();
      runs = runner.runs.length;
      expect(await run(roomy, roomyChat.id, `down:${SONNET}`)).toEqual({ status: 'completed', abandoned: String(reservation) });
      expect(runner.runs).toHaveLength(runs + 2);
      expect(await counted(roomyId)).toBe(2 * reservation);
      // The Users screen shows the same figure that admission counts.
      expect((await account(roomyId)).chargedMicroUsd).toBe(2 * reservation);
      expect(await refusal(await roomy.send(roomyChat.id, 'hello'))).toEqual([403, 'account_spend_limit_reached']);

      // The same holds for trying the same model again.
      await setRoute({ fallbacks: [], maxRetries: 1 });
      const retrying = await TestUser.signIn(api.url);
      const retryingId = (await me(retrying)).userId;
      await limit(retryingId, reservation);
      const retryingChat = await retrying.createChat();
      runs = runner.runs.length;
      expect(await run(retrying, retryingChat.id, 'flaky:1:account-limit')).toEqual({ status: 'failed', abandoned: '0' });
      expect(runner.runs).toHaveLength(runs + 1);
      await limit(retryingId, 3 * reservation);
      runs = runner.runs.length;
      expect(await run(retrying, retryingChat.id, 'flaky:1:account-limit-again')).toEqual({ status: 'completed', abandoned: String(reservation) });
      expect(runner.runs).toHaveLength(runs + 2);
      expect(await counted(retryingId)).toBe(3 * reservation);
    } finally {
      await api.database.query(`delete from settings where key = 'routing'`);
      for (const { key } of routing.availability) api.app.get(Availability).reset(key);
    }
  });

  it("holds an administrator to their own limit too, Playground turns included, and leaves the administrator's other rights alone", async () => {
    const adminId = (await me(admin)).userId;
    expect((await account(adminId)).role).toBe('admin');
    try {
      await limit(adminId, (await counted(adminId)) + reservation);
      const playground = await admin.json<{ id: string }>('POST', '/admin/playground', { agentId: 'claude-code', modelId: SONNET });
      expect((await run(admin, playground.id, 'try')).status).toBe('completed');
      expect(await refusal(await admin.send(playground.id, 'again'))).toEqual([403, 'account_spend_limit_reached']);
      // An ordinary chat of the administrator counts against the same limit.
      const chat = await admin.createChat();
      expect(await refusal(await admin.send(chat.id, 'hello'))).toEqual([403, 'account_spend_limit_reached']);
      // The limit is about turns only: the control center still answers.
      expect((await admin.request('GET', '/admin/limits')).status).toBe(200);
    } finally {
      await limit(adminId, null);
    }
    const audited = await api.database.query(`select 1 from audit_log where action = 'user_spend_limit_changed' and target = $1`, [ADMIN_EMAIL]);
    expect(audited.rowCount).toBe(2);
  });
});

describe('a spending limit of zero on a host that reserves nothing', () => {
  it('still allows the account no turn, and allows turns again once the limit is removed', async () => {
    const config = testConfig({ TURN_RESERVATION_USD: '0' });
    await resetTestData(config);
    const api = await startApi(config, new ScriptedRunner());
    try {
      await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
      const admin = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
      const [user, other] = await Promise.all([TestUser.signIn(api.url), TestUser.signIn(api.url)]);
      const { userId } = await user.json<Me>('POST', '/session');
      const [chat, elsewhere] = await Promise.all([user.createChat(), other.createChat()]);
      expect((await admin?.request('PUT', `/admin/users/${userId}/spend-limit`, { limitMicroUsd: 0 }))?.status).toBe(204);

      const refused = await user.send(chat.id, 'hello');
      expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([403, 'account_spend_limit_reached']);
      expect((await api.database.query('select 1 from turns where owner_id = $1', [userId])).rowCount).toBe(0);
      const allowed = await other.send(elsewhere.id, 'hello');
      expect(allowed.status).toBe(200);
      await readStream(allowed);

      expect((await admin?.request('PUT', `/admin/users/${userId}/spend-limit`, { limitMicroUsd: null }))?.status).toBe(204);
      const next = await user.send(chat.id, 'hello');
      expect(next.status).toBe(200);
      await readStream(next);
    } finally {
      await api.close();
    }
  });
});
