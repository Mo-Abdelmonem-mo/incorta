import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Sessions } from '../src/auth/principal.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, textOf, until } from './support/backend.js';
import { ScriptedRunner } from './support/scripted-runner.js';

const ADMIN_EMAIL = 'admin@example.test';
const ADMIN_PASSWORD = 'a synthetic test password';
const OTHER_ADMIN_EMAIL = 'second-admin@example.test';
const NO_ID = '00000000-0000-4000-8000-000000000000';

interface Account {
  id: string;
  email: string;
  role: string;
  createdAt: string;
  disabledAt: string | null;
  activeSessions: number;
  lastSignInAt: string | null;
  chats: number;
  turns: number;
  chargedMicroUsd: number;
}
interface UsersView {
  users: Account[];
  earlier: { accounts: number; chats: number; turns: number; chargedMicroUsd: number };
}
interface Created {
  id: string;
  email: string;
  password: string;
}

/** Every route that needs a session, with something plausible to send. Health and sign-in are the only others. */
const GUARDED: ReadonlyArray<[method: string, path: string, body?: unknown]> = [
  ['POST', '/session'],
  ['PUT', '/session/password', { currentPassword: 'x', newPassword: 'a new synthetic password' }],
  ['GET', '/agents'],
  ['GET', '/agents/profiles'],
  ['GET', '/chats'],
  ['POST', '/chats', { agentId: 'claude-code', modelId: 'claude-sonnet-5-5' }],
  ['GET', `/chats/${NO_ID}`],
  ['PATCH', `/chats/${NO_ID}`, { title: 'x' }],
  ['DELETE', `/chats/${NO_ID}`],
  ['POST', `/chats/${NO_ID}/turns`, { message: { id: 'm1', text: 'hello' } }],
  ['GET', `/chats/${NO_ID}/turns`],
  ['GET', `/chats/${NO_ID}/stream`],
  ['POST', `/chats/${NO_ID}/turns/${NO_ID}/stop`],
  ['POST', `/chats/${NO_ID}/turns/${NO_ID}/answer`, { toolCallId: 't', output: {} }],
  ['GET', `/chats/${NO_ID}/sandbox`],
  ['GET', `/chats/${NO_ID}/files`],
  ['GET', `/chats/${NO_ID}/files/content?path=a.txt`],
  ['POST', `/chats/${NO_ID}/attachments`],
  ['GET', `/chats/${NO_ID}/attachments/${NO_ID}`],
  ['DELETE', `/chats/${NO_ID}/attachments/${NO_ID}`],
  ['GET', '/admin/overview'],
  ['GET', '/admin/users'],
  ['POST', '/admin/users', { email: 'x@example.test' }],
  ['PUT', `/admin/users/${NO_ID}/status`, { enabled: false }],
  ['POST', `/admin/users/${NO_ID}/password-reset`],
  ['POST', `/admin/users/${NO_ID}/sessions/revoke`],
];

describe('accounts', () => {
  const config = testConfig();
  let api: TestApi;
  let runner: ScriptedRunner;
  let admin: TestUser;

  const signIn = async (email: string, password: string): Promise<TestUser> => {
    const user = await TestUser.signInAs(api.url, email, password);
    if (user === undefined) throw new Error(`${email} could not sign in.`);
    return user;
  };
  const createUser = (email: string): Promise<Created> => admin.json<Created>('POST', '/admin/users', { email });
  const account = async (id: string): Promise<Account> => {
    const found = (await admin.json<UsersView>('GET', '/admin/users')).users.find((user) => user.id === id);
    if (found === undefined) throw new Error('The account is not listed.');
    return found;
  };
  const statusOf = async (user: TestUser, method: string, path: string, body?: unknown): Promise<number> => {
    const response = await user.request(method, path, body);
    await response.text();
    return response.status;
  };
  const auditText = async (): Promise<string> => JSON.stringify(await admin.json('GET', '/admin/audit'));

  beforeAll(async () => {
    await resetTestData(config);
    runner = new ScriptedRunner();
    api = await startApi(config, runner);
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    await api.app.get(Sessions).createAdmin(OTHER_ADMIN_EMAIL, ADMIN_PASSWORD);
    admin = await signIn(ADMIN_EMAIL, ADMIN_PASSWORD);
  });

  afterAll(async () => {
    await api.close();
  });

  it('answers 401 on every route when no session is sent, and creates no account', async () => {
    const before = await api.database.query('select 1 from users');
    for (const [method, path, body] of GUARDED) {
      const response = await fetch(`${api.url}/api${path}`, {
        method,
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      });
      expect(`${method} ${path} ${response.status}`).toBe(`${method} ${path} 401`);
      expect(response.headers.getSetCookie()).toEqual([]);
    }
    expect((await api.database.query('select 1 from users')).rowCount).toBe(before.rowCount);
    // The one route that needs no session: it reports whether the parts are up (503 when one is
    // not, as where no sandbox server runs) and says nothing about the application's data.
    expect([200, 503]).toContain((await fetch(`${api.url}/api/health`)).status);
  });

  it('lets an administrator create a regular user, who signs in with the password shown once', async () => {
    const created = await createUser('  Nora@Example.Test ');
    expect(created.email).toBe('nora@example.test');
    expect(created.password).toMatch(/^[\w-]{20}$/);

    const nora = await signIn('nora@example.test', created.password);
    expect(await nora.json('POST', '/session')).toEqual({ userId: created.id, role: 'user', email: 'nora@example.test' });
    expect(await TestUser.signInAs(api.url, 'nora@example.test', `${created.password}x`)).toBeUndefined();

    const listed = await account(created.id);
    expect(listed).toMatchObject({ role: 'user', disabledAt: null, activeSessions: 1, chats: 0, turns: 0, chargedMicroUsd: 0 });
    expect(Date.parse(listed.createdAt)).toBeGreaterThan(Date.now() - 60_000);
    expect(listed.lastSignInAt).not.toBeNull();

    // The password is in the reply that created it and nowhere else.
    const stored = await api.database.query<{ password_hash: string }>('select password_hash from users where id = $1', [created.id]);
    expect(stored.rows[0]?.password_hash).toMatch(/^scrypt:/);
    expect(JSON.stringify(await admin.json('GET', '/admin/users'))).not.toContain(created.password);
    expect(await auditText()).not.toContain(created.password);
    expect(api.logs.join('\n')).not.toContain(created.password);
    expect(await auditText()).toContain('user_created');
  });

  it('refuses a duplicate address, a malformed one, and any attempt to choose a role or a password', async () => {
    await createUser('dup@example.test');
    expect(await statusOf(admin, 'POST', '/admin/users', { email: 'DUP@example.test' })).toBe(409);
    expect(await statusOf(admin, 'POST', '/admin/users', { email: 'not an address' })).toBe(400);
    expect(await statusOf(admin, 'POST', '/admin/users', {})).toBe(400);

    // Extra fields are ignored: the account is a regular user with a password made by the server.
    const sneaky = await admin.json<Created>('POST', '/admin/users', { email: 'sneaky@example.test', role: 'admin', password: 'chosen by the caller' });
    expect((await account(sneaky.id)).role).toBe('user');
    expect(await TestUser.signInAs(api.url, 'sneaky@example.test', 'chosen by the caller')).toBeUndefined();
  });

  it('keeps every user-management route for administrators, and offers no way to change a role', async () => {
    const created = await createUser('plain@example.test');
    const plain = await signIn('plain@example.test', created.password);
    for (const [method, path, body] of GUARDED.filter(([, path]) => path.startsWith('/admin'))) {
      expect(`${method} ${path} ${await statusOf(plain, method, path, body)}`).toBe(`${method} ${path} 403`);
    }
    // A regular user cannot act on their own account through these routes either.
    expect(await statusOf(plain, 'POST', `/admin/users/${created.id}/password-reset`)).toBe(403);

    for (const [method, path] of [['PUT', `/admin/users/${created.id}`], ['PATCH', `/admin/users/${created.id}`], ['PUT', `/admin/users/${created.id}/role`]] as const) {
      expect(await statusOf(admin, method, path, { role: 'admin' })).toBe(404);
    }
    expect((await account(created.id)).role).toBe('user');
  });

  it('leaves administrator accounts alone: no disabling, reset or sign-out of oneself or another administrator', async () => {
    const view = await admin.json<UsersView>('GET', '/admin/users');
    const admins = view.users.filter((user) => user.role === 'admin');
    expect(admins.map((user) => user.email).sort()).toEqual([ADMIN_EMAIL, OTHER_ADMIN_EMAIL]);
    for (const target of admins) {
      expect(await statusOf(admin, 'PUT', `/admin/users/${target.id}/status`, { enabled: false })).toBe(403);
      expect(await statusOf(admin, 'POST', `/admin/users/${target.id}/password-reset`)).toBe(403);
      expect(await statusOf(admin, 'POST', `/admin/users/${target.id}/sessions/revoke`)).toBe(403);
    }
    expect(await statusOf(admin, 'PUT', `/admin/users/${NO_ID}/status`, { enabled: false })).toBe(404);
    expect(await statusOf(admin, 'PUT', '/admin/users/not-an-id/status', { enabled: false })).toBe(404);
    // Both administrators can still sign in, and this session still works.
    expect(await TestUser.signInAs(api.url, OTHER_ADMIN_EMAIL, ADMIN_PASSWORD)).toBeDefined();
    expect(await statusOf(admin, 'GET', '/admin/users')).toBe(200);
  });

  it('disables an account at once: its sessions end, its running turn stops, and it cannot sign in until enabled', async () => {
    const created = await createUser('dana@example.test');
    const dana = await signIn('dana@example.test', created.password);
    const chat = await dana.createChat();
    const running = await dana.send(chat.id, 'hold');
    await until(() => runner.holding === 1);

    expect(await statusOf(admin, 'PUT', `/admin/users/${created.id}/status`, { enabled: false })).toBe(204);
    // The open stream ends because the turn was stopped, not because the browser let go.
    expect(textOf(await readStream(running))).toBe('before ');
    const turn = await api.database.query<{ status: string; error_code: string | null }>('select status, error_code from turns where chat_id = $1', [chat.id]);
    expect(turn.rows).toEqual([{ status: 'cancelled', error_code: 'stopped_by_admin' }]);
    runner.holding = 0;

    for (const [method, path, body] of [['GET', '/chats'], ['GET', `/chats/${chat.id}`], ['POST', `/chats/${chat.id}/turns`, { message: { id: 'm2', text: 'again' } }]] as const) {
      expect(await statusOf(dana, method, path, body)).toBe(401);
    }
    expect(await TestUser.signInAs(api.url, 'dana@example.test', created.password)).toBeUndefined();
    expect(await account(created.id)).toMatchObject({ activeSessions: 0, chats: 1, turns: 1 });
    expect((await account(created.id)).disabledAt).not.toBeNull();
    // The refusal is recorded with its reason, and the browser was told nothing more than "not right".
    const refused = await api.database.query(`select 1 from audit_log where action = 'sign_in_failed' and detail->>'reason' = 'account_disabled'`);
    expect(refused.rowCount).toBe(1);

    expect(await statusOf(admin, 'PUT', `/admin/users/${created.id}/status`, { enabled: true })).toBe(204);
    const back = await signIn('dana@example.test', created.password);
    // Nothing was lost while the account was disabled.
    expect(await back.json<unknown[]>('GET', '/chats')).toHaveLength(1);
  });

  it('checks the account on every request, so a session row left behind for a disabled account is worth nothing', async () => {
    const created = await createUser('erin@example.test');
    const erin = await signIn('erin@example.test', created.password);
    await api.database.query('update users set disabled_at = now() where id = $1', [created.id]);
    expect(await statusOf(erin, 'GET', '/chats')).toBe(401);
    await api.database.query('update users set disabled_at = null where id = $1', [created.id]);
    expect(await statusOf(erin, 'GET', '/chats')).toBe(200);
  });

  it('revokes a user\'s sessions and resets a password, each ending every session of that account only', async () => {
    const [first, second] = [await createUser('finn@example.test'), await createUser('gail@example.test')];
    const finnLaptop = await signIn('finn@example.test', first.password);
    const finnPhone = await signIn('finn@example.test', first.password);
    const gail = await signIn('gail@example.test', second.password);

    // Finn has a turn running; Gail has one too, which must be left alone.
    const [finnChat, gailChat] = [await finnLaptop.createChat(), await gail.createChat()];
    const finnStream = await finnLaptop.send(finnChat.id, 'hold');
    const gailStream = await gail.send(gailChat.id, 'hold');
    await until(() => runner.holding === 2);

    expect(await admin.json('POST', `/admin/users/${first.id}/sessions/revoke`)).toEqual({ revoked: 2, stoppedTurns: 1 });
    // The turn was stopped as any stop does it: what it had produced is kept, and it is not run again.
    expect(textOf(await readStream(finnStream))).toBe('before ');
    const turns = await api.database.query<{ chat_id: string; status: string; error_code: string | null }>(
      'select chat_id, status, error_code from turns where chat_id = any($1::uuid[])', [[finnChat.id, gailChat.id]]);
    expect(turns.rows.find((row) => row.chat_id === finnChat.id)).toMatchObject({ status: 'cancelled', error_code: 'stopped_by_admin' });
    expect(turns.rows.find((row) => row.chat_id === gailChat.id)).toMatchObject({ status: 'running' });
    const kept = await api.database.query<{ parts: unknown }>(`select parts from messages where chat_id = $1 and role = 'assistant'`, [finnChat.id]);
    expect(JSON.stringify(kept.rows)).toContain('before ');
    const gailTurn = (await gail.json<{ activeTurn: { id: string } }>('GET', `/chats/${gailChat.id}`)).activeTurn.id;
    expect(await statusOf(gail, 'POST', `/chats/${gailChat.id}/turns/${gailTurn}/stop`)).toBe(204);
    await readStream(gailStream);
    runner.holding = 0;
    expect(await statusOf(finnLaptop, 'GET', '/chats')).toBe(401);
    expect(await statusOf(finnPhone, 'GET', '/chats')).toBe(401);
    expect(await statusOf(gail, 'GET', '/chats')).toBe(200);
    // Revoking is not disabling: the same password signs in again.
    const again = await signIn('finn@example.test', first.password);

    const reset = await admin.json<{ password: string }>('POST', `/admin/users/${first.id}/password-reset`);
    expect(reset.password).toMatch(/^[\w-]{20}$/);
    expect(reset.password).not.toBe(first.password);
    expect(await statusOf(again, 'GET', '/chats')).toBe(401);
    expect(await TestUser.signInAs(api.url, 'finn@example.test', first.password)).toBeUndefined();
    expect(await TestUser.signInAs(api.url, 'finn@example.test', reset.password)).toBeDefined();
    expect(await auditText()).not.toContain(reset.password);
    expect(api.logs.join('\n')).not.toContain(reset.password);
  });

  it('stops a running turn when the password is reset: its partial reply is kept and the old session is worth nothing', async () => {
    const created = await createUser('omar@example.test');
    const omar = await signIn('omar@example.test', created.password);
    const chat = await omar.createChat();
    const running = await omar.send(chat.id, 'hold');
    await until(() => runner.holding === 1);

    const reset = await admin.json<{ password: string }>('POST', `/admin/users/${created.id}/password-reset`);
    // The open stream ends because the turn was stopped; it is not left running for a session nobody holds.
    expect(textOf(await readStream(running))).toBe('before ');
    runner.holding = 0;
    const turn = await api.database.query<{ status: string; error_code: string | null; finished: boolean }>(
      'select status, error_code, finished_at is not null as finished from turns where chat_id = $1',
      [chat.id],
    );
    expect(turn.rows).toEqual([{ status: 'cancelled', error_code: 'stopped_by_admin', finished: true }]);
    // What it had written is kept, and nothing after the stop was added.
    const kept = await api.database.query<{ parts: unknown }>(`select parts from messages where chat_id = $1 and role = 'assistant'`, [chat.id]);
    expect(JSON.stringify(kept.rows)).toContain('before ');
    expect(JSON.stringify(kept.rows)).not.toContain('after');

    for (const [method, path, body] of [['GET', '/chats'], ['GET', `/chats/${chat.id}`], ['POST', `/chats/${chat.id}/turns`, { message: { id: 'm2', text: 'again' } }]] as const) {
      expect(await statusOf(omar, method, path, body)).toBe(401);
    }
    expect(await TestUser.signInAs(api.url, 'omar@example.test', created.password)).toBeUndefined();
    // The new password works, and the chat with its partial reply is still the account's.
    const back = await signIn('omar@example.test', reset.password);
    expect(await back.json<unknown[]>('GET', '/chats')).toHaveLength(1);
    expect(await auditText()).toContain('user_password_reset');
    expect(await auditText()).not.toContain(reset.password);
  });

  it('lets a user change their own password, which ends their other sessions and keeps this one', async () => {
    const created = await createUser('hana@example.test');
    const here = await signIn('hana@example.test', created.password);
    const elsewhere = await signIn('hana@example.test', created.password);
    const chosen = 'a password hana chose herself';

    expect(await statusOf(here, 'PUT', '/session/password', { currentPassword: 'not it', newPassword: chosen })).toBe(403);
    expect(await statusOf(here, 'PUT', '/session/password', { currentPassword: created.password, newPassword: 'too short' })).toBe(400);
    expect(await statusOf(here, 'PUT', '/session/password', { currentPassword: created.password, newPassword: chosen })).toBe(204);

    expect(await statusOf(here, 'GET', '/chats')).toBe(200);
    expect(await statusOf(elsewhere, 'GET', '/chats')).toBe(401);
    expect(await TestUser.signInAs(api.url, 'hana@example.test', created.password)).toBeUndefined();
    expect(await TestUser.signInAs(api.url, 'hana@example.test', chosen)).toBeDefined();
    expect(await auditText()).not.toContain(chosen);
  });

  it('ends a session when it expires and when its owner signs out', async () => {
    const created = await createUser('ivan@example.test');
    const ivan = await signIn('ivan@example.test', created.password);
    const lifetime = await api.database.query<{ hours: number }>(
      `select round(extract(epoch from expires_at - created_at) / 3600)::int as hours from auth_sessions where user_id = $1`,
      [created.id],
    );
    expect(lifetime.rows).toEqual([{ hours: 12 }]);

    await api.database.query(`update auth_sessions set expires_at = now() - interval '1 second' where user_id = $1`, [created.id]);
    expect(await statusOf(ivan, 'GET', '/chats')).toBe(401);
    expect(await statusOf(ivan, 'POST', '/session')).toBe(401);

    const again = await signIn('ivan@example.test', created.password);
    expect(await statusOf(again, 'POST', '/session/sign-out')).toBe(204);
    expect(await statusOf(again, 'GET', '/chats')).toBe(401);
  });

  it('keeps each user\'s chats, turns, streams and attachments from every other account, administrators included', async () => {
    const [first, second] = [await createUser('judy@example.test'), await createUser('karl@example.test')];
    const judy = await signIn('judy@example.test', first.password);
    const karl = await signIn('karl@example.test', second.password);
    const chat = await judy.createChat();
    expect(textOf(await readStream(await judy.send(chat.id, 'hello')))).not.toBe('');
    const uploaded = await judy.request('POST', `/chats/${chat.id}/attachments`, undefined, { 'content-type': 'text/plain', 'x-file-name': 'note.txt' }, new TextEncoder().encode('private'));
    expect(uploaded.status).toBe(201);
    const { id: attachmentId } = (await uploaded.json()) as { id: string };
    const turns = await api.database.query<{ id: string }>('select id from turns where chat_id = $1', [chat.id]);
    const turnId = turns.rows[0]?.id ?? '';

    const reaches: ReadonlyArray<[method: string, path: string, body?: unknown]> = [
      ['GET', `/chats/${chat.id}`],
      ['PATCH', `/chats/${chat.id}`, { title: 'taken' }],
      ['POST', `/chats/${chat.id}/turns`, { message: { id: 'x1', text: 'hello' } }],
      ['GET', `/chats/${chat.id}/turns`],
      ['GET', `/chats/${chat.id}/stream`],
      ['POST', `/chats/${chat.id}/turns/${turnId}/stop`],
      ['POST', `/chats/${chat.id}/turns/${turnId}/answer`, { toolCallId: 't', output: {} }],
      ['GET', `/chats/${chat.id}/sandbox`],
      ['GET', `/chats/${chat.id}/files`],
      ['GET', `/chats/${chat.id}/files/content?path=a.txt`],
      ['GET', `/chats/${chat.id}/attachments/${attachmentId}`],
      ['DELETE', `/chats/${chat.id}/attachments/${attachmentId}`],
      ['DELETE', `/chats/${chat.id}`],
    ];
    for (const intruder of [karl, admin]) {
      expect(await intruder.json<unknown[]>('GET', '/chats')).toEqual([]);
      for (const [method, path, body] of reaches) {
        expect(`${method} ${path} ${await statusOf(intruder, method, path, body)}`).toBe(`${method} ${path} 404`);
      }
    }
    // Nothing of it was changed or removed, and no turn ran on the owner's account.
    expect(await judy.json('GET', `/chats/${chat.id}`)).toMatchObject({ chat: { title: 'New chat' } });
    expect((await judy.request('GET', `/chats/${chat.id}/attachments/${attachmentId}`)).status).toBe(200);
    expect((await api.database.query('select 1 from turns where chat_id = $1', [chat.id])).rowCount).toBe(1);
    expect(await account(first.id)).toMatchObject({ chats: 1, turns: 1 });
    expect(await account(second.id)).toMatchObject({ chats: 0, turns: 0 });
  });

  it('keeps chats from before sign-in was required, reachable by no session and given to no account', async () => {
    // An account as browsers used to get: no address, no password, a 30-day session.
    const token = randomBytes(32).toString('base64url');
    const earlier = await api.database.query<{ id: string }>('insert into users default values returning id');
    const earlierId = earlier.rows[0]?.id ?? '';
    await api.database.query(`insert into auth_sessions (token_hash, user_id, expires_at) values ($1, $2, now() + interval '30 days')`, [
      createHash('sha256').update(token).digest(),
      earlierId,
    ]);
    const chat = await api.database.query<{ id: string }>(
      `insert into chats (owner_id, title, agent_id, provider_id, model_id) values ($1, 'From before', 'claude-code', 'anthropic', 'claude-sonnet-5-5') returning id`,
      [earlierId],
    );
    const chatId = chat.rows[0]?.id ?? '';
    await api.database.query(
      `insert into turns (chat_id, owner_id, client_request_id, status, assistant_message_id, agent_id, provider_id, model_id, reserved_microusd, charged_microusd, finished_at)
       values ($1, $2, 'r1', 'completed', 'a1', 'claude-code', 'anthropic', 'claude-sonnet-5-5', 500000, 1200, now())`,
      [chatId, earlierId],
    );

    const cookie = { cookie: `incorta_session=${token}` };
    for (const path of ['/chats', `/chats/${chatId}`, `/chats/${chatId}/stream`]) {
      expect((await fetch(`${api.url}/api${path}`, { headers: cookie })).status).toBe(401);
    }
    expect((await fetch(`${api.url}/api/session`, { method: 'POST', headers: cookie })).status).toBe(401);

    const view = await admin.json<UsersView>('GET', '/admin/users');
    expect(view.earlier).toMatchObject({ accounts: 1, chats: 1, turns: 1, chargedMicroUsd: 1200 });
    expect(view.users.some((user) => user.id === earlierId)).toBe(false);
    // It cannot be given a password or enabled through the control center.
    expect(await statusOf(admin, 'POST', `/admin/users/${earlierId}/password-reset`)).toBe(404);
    expect(await statusOf(admin, 'PUT', `/admin/users/${earlierId}/status`, { enabled: true })).toBe(404);
    // Still there, still owned by the account that made it.
    const kept = await api.database.query<{ owner_id: string }>('select owner_id from chats where id = $1', [chatId]);
    expect(kept.rows).toEqual([{ owner_id: earlierId }]);
    for (const user of view.users) expect(await api.database.query('select 1 from chats where id = $1 and owner_id = $2', [chatId, user.id])).toMatchObject({ rowCount: 0 });
  });

  it('keeps an existing administrator working, and the host command re-enables and never demotes', async () => {
    const created = await createUser('lena@example.test');
    await admin.request('PUT', `/admin/users/${created.id}/status`, { enabled: false });
    // On the host, `pnpm admin:create` with that address makes it an administrator with a new password.
    await api.app.get(Sessions).createAdmin('lena@example.test', 'a password typed on the host');
    const lena = await signIn('lena@example.test', 'a password typed on the host');
    expect(await statusOf(lena, 'GET', '/admin/users')).toBe(200);
    expect(await account(created.id)).toMatchObject({ role: 'admin', disabledAt: null });
  });
});
