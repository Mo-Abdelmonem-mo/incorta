import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Sessions } from '../src/auth/principal.js';
import { resetTestData, routesOf, startApi, type TestApi, testConfig, TestUser } from './support/backend.js';
import { ScriptedRunner } from './support/scripted-runner.js';

const ADMIN_EMAIL = 'admin@example.test';
const ADMIN_PASSWORD = 'canary admin password';
const CHOSEN = 'canary password its owner chose';
const NO_ID = '00000000-0000-4000-8000-000000000000';
const REFUSED = { status: 403, code: 'password_change_required' };

interface Reply {
  status: number;
  code: string | undefined;
  body: Record<string, unknown>;
  cookie: string;
}

/**
 * The rule that a password an administrator handed out must be replaced first. Every request here
 * is a plain one: `TestUser.signInAs` takes the rule as satisfied and would hide what is tested.
 */
describe('a password an administrator handed out', () => {
  const config = testConfig();
  let api: TestApi;
  let admin: TestUser;

  const call = async (cookie: string, method: string, path: string, body?: unknown): Promise<Reply> => {
    const response = await fetch(`${api.url}/api${path}`, {
      method,
      headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await response.text();
    const parsed = (text.startsWith('{') ? JSON.parse(text) : {}) as Record<string, unknown>;
    return { status: response.status, code: parsed['code'] as string | undefined, body: parsed, cookie: (response.headers.getSetCookie()[0] ?? '').split(';')[0] ?? '' };
  };
  const signIn = (email: string, password: string): Promise<Reply> => call('', 'POST', '/session/sign-in', { email, password });
  const change = (cookie: string, currentPassword: string, newPassword: string): Promise<Reply> => call(cookie, 'PUT', '/session/password', { currentPassword, newPassword });
  const createUser = (email: string): Promise<{ id: string; password: string }> => admin.json('POST', '/admin/users', { email });

  beforeAll(async () => {
    await resetTestData(config);
    api = await startApi(config, new ScriptedRunner());
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const signedIn = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
    if (signedIn === undefined) throw new Error('The administrator could not sign in.');
    admin = signedIn;
  });

  afterAll(async () => {
    await api.close();
  });

  it('opens nothing but who one is, the change itself and signing out, on every route there is', async () => {
    const { password } = await createUser('nora@example.test');
    const { status, body, cookie } = await signIn('nora@example.test', password);
    expect([status, body['mustChangePassword']]).toEqual([200, true]);
    expect((await call(cookie, 'POST', '/session')).body).toMatchObject({ email: 'nora@example.test', role: 'user', mustChangePassword: true });

    const open = new Set(['GET /health', 'POST /session', 'POST /session/sign-in', 'POST /session/sign-out', 'PUT /session/password']);
    const all = routesOf(api, () => NO_ID);
    expect(all.map(({ method, path }) => `${method} ${path}`)).toEqual(expect.arrayContaining([...open, `GET /chats/${NO_ID}/stream`, `POST /chats/${NO_ID}/preview-session`, `POST /chats/${NO_ID}/attachments`, 'POST /admin/skills/import']));
    for (const { method, path } of all) {
      if (open.has(`${method} ${path}`)) continue;
      const refused = await call(cookie, method, path);
      expect({ route: `${method} ${path}`, status: refused.status, code: refused.code }).toEqual({ route: `${method} ${path}`, ...REFUSED });
    }
    expect((await call(cookie, 'POST', '/session/sign-out')).status).toBe(204);
    expect((await call(cookie, 'POST', '/session')).status).toBe(401);
  });

  it('is replaced by its owner, not with itself, and then the same session works everywhere', async () => {
    const { password } = await createUser('omar@example.test');
    const { cookie } = await signIn('omar@example.test', password);
    expect(await change(cookie, password, password)).toMatchObject({ status: 422, code: 'password_unchanged' });
    expect(await change(cookie, 'not the password', CHOSEN)).toMatchObject({ status: 403, code: 'password_not_right' });
    expect(await call(cookie, 'GET', '/chats')).toMatchObject(REFUSED);

    expect((await change(cookie, password, CHOSEN)).status).toBe(204);
    expect((await call(cookie, 'GET', '/chats')).status).toBe(200);
    expect((await call(cookie, 'POST', '/session')).body).not.toHaveProperty('mustChangePassword');
    expect((await signIn('omar@example.test', password)).status).toBe(401);
    expect((await signIn('omar@example.test', CHOSEN)).body).not.toHaveProperty('mustChangePassword');
  });

  it('is asked for again after a reset, which also ends the preview addresses given out before', async () => {
    const { id, password } = await createUser('pia@example.test');
    const { cookie } = await signIn('pia@example.test', password);
    await change(cookie, password, CHOSEN);
    const chat = await call(cookie, 'POST', '/chats', { agentId: 'claude-code', modelId: 'claude-sonnet-5-5' });
    const preview = async (): Promise<Reply> => call(cookie, 'POST', `/chats/${String(chat.body['id'])}/preview-session`);
    const issued = await preview();
    expect(issued.status).toBe(200);

    const reset = await admin.json<{ password: string }>('POST', `/admin/users/${id}/password-reset`);
    expect((await preview()).status).toBe(401);
    // The session the address was given to is gone, and with it everything the address opened.
    expect((await api.database.query('select 1 from auth_sessions where user_id = $1', [id])).rowCount).toBe(0);
    const again = await signIn('pia@example.test', reset.password);
    expect(again.body['mustChangePassword']).toBe(true);
    expect(await call(again.cookie, 'POST', `/chats/${String(chat.body['id'])}/preview-session`)).toMatchObject(REFUSED);
    expect(await call(again.cookie, 'GET', `/chats/${String(chat.body['id'])}/stream`)).toMatchObject(REFUSED);
  });

  it('is not asked for where the password was typed on the host, nor of an account from before the rule', async () => {
    expect((await signIn(ADMIN_EMAIL, ADMIN_PASSWORD)).body).not.toHaveProperty('mustChangePassword');
    // An account an administrator made, which the host command then takes over.
    await createUser('lena@example.test');
    await api.app.get(Sessions).createAdmin('lena@example.test', 'canary typed on the host');
    const lena = await signIn('lena@example.test', 'canary typed on the host');
    expect(lena.body).toMatchObject({ role: 'admin' });
    expect(lena.body).not.toHaveProperty('mustChangePassword');
    // The column's default is what every account that existed already has.
    expect((await (await TestUser.signIn(api.url)).request('GET', '/chats')).status).toBe(200);
  });
});
