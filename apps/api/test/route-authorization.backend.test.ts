import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Sessions } from '../src/auth/principal.js';
import { readStream, resetTestData, routesOf, startApi, type TestApi, testConfig, TestUser } from './support/backend.js';
import { ScriptedRunner } from './support/scripted-runner.js';

const ADMIN_EMAIL = 'admin@example.test';
const ADMIN_PASSWORD = 'canary admin password';
const NO_ID = '00000000-0000-4000-8000-000000000000';

/** Who may reach what, over every route the application has and not over a list kept here. */
describe('authorization of every route', () => {
  const config = testConfig();
  let api: TestApi;

  beforeAll(async () => {
    await resetTestData(config);
    api = await startApi(config, new ScriptedRunner());
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
  });

  afterAll(async () => {
    await api.close();
  });

  const answer = async (route: string, response: Response): Promise<[string, number, string | undefined]> => {
    const text = await response.text();
    return [route, response.status, text.startsWith('{') ? (JSON.parse(text) as { code?: string }).code : undefined];
  };

  it('needs a session for everything but the health check and the session itself', async () => {
    const open = new Set(['GET /health', 'POST /session/sign-in', 'POST /session/sign-out']);
    const all = routesOf(api, () => NO_ID);
    expect(all.length).toBeGreaterThan(60);
    expect(all.map(({ method, path }) => `${method} ${path}`)).toEqual(expect.arrayContaining([...open]));
    for (const { method, path } of all.filter((route) => !open.has(`${route.method} ${route.path}`))) {
      const route = `${method} ${path}`;
      expect(await answer(route, await fetch(`${api.url}/api${path}`, { method }))).toEqual([route, 401, 'not_signed_in']);
    }
  });

  it('needs an administrator for the whole control center', async () => {
    const user = await TestUser.signIn(api.url);
    const control = routesOf(api, () => NO_ID).filter(({ path }) => path.startsWith('/admin'));
    expect(control.length).toBeGreaterThan(40);
    for (const { method, path } of control) {
      const route = `${method} ${path}`;
      expect(await answer(route, await user.request(method, path))).toEqual([route, 403, 'admin_required']);
    }
  });

  it('reports another account\'s chat as missing on every route of a chat, to an administrator too', async () => {
    const owner = await TestUser.signIn(api.url);
    const stranger = await TestUser.signIn(api.url);
    const admin = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
    if (admin === undefined) throw new Error('The administrator could not sign in.');
    const chat = await owner.createChat();
    await readStream(await owner.send(chat.id, 'hello'));
    const { rows } = await api.database.query<{ id: string }>('select id from turns where chat_id = $1', [chat.id]);
    const turnId = rows[0]?.id ?? '';
    const uploaded = await owner.request('POST', `/chats/${chat.id}/attachments`, undefined, { 'content-type': 'text/plain' }, new TextEncoder().encode('private'));
    const { id: attachmentId } = (await uploaded.json()) as { id: string };

    const own: Readonly<Record<string, string>> = { chatId: chat.id, turnId, attachmentId };
    // What a route refuses before it looks at the chat, unless it is well formed.
    const bodies: Readonly<Record<string, unknown>> = {
      [`PATCH /chats/${chat.id}`]: { title: 'taken' },
      [`POST /chats/${chat.id}/turns`]: { message: { id: 'm1', text: 'hello' } },
      [`POST /chats/${chat.id}/turns/${turnId}/answer`]: { toolCallId: 't', output: {} },
    };
    const reached = routesOf(api, (name) => own[name] ?? NO_ID).filter(({ path }) => path.startsWith(`/chats/${chat.id}`));
    expect(reached.length).toBeGreaterThanOrEqual(15);
    for (const intruder of [stranger, admin]) {
      for (const { method, path } of reached) {
        const name = `${method} ${path}`;
        const file = name === `POST /chats/${chat.id}/attachments` ? new TextEncoder().encode('x') : undefined;
        const [route, status] = await answer(name, await intruder.request(method, path, bodies[name], file === undefined ? {} : { 'content-type': 'text/plain' }, file));
        expect([route, status]).toEqual([name, 404]);
      }
    }
    // Still there, unchanged, for its owner.
    expect(await owner.json('GET', `/chats/${chat.id}`)).toMatchObject({ chat: { title: 'New chat' } });
    expect((await owner.request('GET', `/chats/${chat.id}/attachments/${attachmentId}`)).status).toBe(200);
  });
});
