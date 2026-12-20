import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resetTestData, startApi, type TestApi, testConfig, TEST_API_KEY, TestUser } from './support/backend.js';
import { ScriptedRunner } from './support/scripted-runner.js';

interface ChatView {
  id: string;
  title: string;
  agentId: string;
  providerId: string;
  modelId: string;
}

describe('sessions, agent selection and chats', () => {
  const config = testConfig();
  let api: TestApi;
  let alice: TestUser;
  let bob: TestUser;
  const seen: string[] = [];

  beforeAll(async () => {
    await resetTestData(config);
    api = await startApi(config, new ScriptedRunner());
    alice = await TestUser.signIn(api.url);
    bob = await TestUser.signIn(api.url);
  });

  afterAll(async () => {
    await api.close();
  });

  it('issues an HttpOnly, SameSite=Strict session cookie and requires it everywhere else', async () => {
    const response = await fetch(`${api.url}/api/session`, { method: 'POST' });
    const cookie = response.headers.getSetCookie()[0] ?? '';
    expect(cookie).toMatch(/^incorta_session=[\w-]{43};/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect(await response.json()).toMatchObject({ role: 'user' });

    for (const path of ['/chats', '/agents']) {
      expect((await fetch(`${api.url}/api${path}`)).status).toBe(401);
    }
    const forged = await fetch(`${api.url}/api/chats`, { headers: { cookie: 'incorta_session=not-a-real-session' } });
    expect(forged.status).toBe(401);
  });

  it('refuses a state-changing request from another origin', async () => {
    const body = { agentId: 'claude-code', modelId: 'claude-sonnet-5-5' };
    const foreign = await alice.request('POST', '/chats', body, { origin: 'https://evil.example' });
    expect(foreign.status).toBe(403);
    const own = await alice.request('POST', '/chats', body, { origin: 'http://localhost:5173' });
    expect(own.status).toBe(201);
    await alice.request('DELETE', `/chats/${((await own.json()) as ChatView).id}`);
  });

  it('lists the allowed agents and models and says only whether each provider is configured', async () => {
    const response = await alice.request('GET', '/agents');
    const text = await response.text();
    seen.push(text);
    const agents = JSON.parse(text) as Array<{ id: string; models: Array<{ id: string; available: boolean }> }>;
    expect(agents.map((agent) => agent.id)).toEqual(['claude-code', 'opencode']);
    const models = (id: string) => agents.find((agent) => agent.id === id)?.models ?? [];
    expect(models('claude-code').every((model) => model.id.startsWith('claude-') && model.available)).toBe(true);
    // The test configuration has an Anthropic credential and no OpenAI credential.
    expect(models('opencode').filter((model) => model.id.startsWith('gpt-')).every((model) => !model.available)).toBe(true);
    expect(models('opencode').some((model) => model.id.startsWith('claude-'))).toBe(true);
  });

  it('creates a chat only for a combination the catalog allows', async () => {
    const created = await alice.json<ChatView>('POST', '/chats', { agentId: 'opencode', modelId: 'gpt-5.6', title: '  Sales report  ' });
    expect(created).toMatchObject({ title: 'Sales report', agentId: 'opencode', providerId: 'openai', modelId: 'gpt-5.6' });

    const rejected = [
      { agentId: 'claude-code', modelId: 'gpt-5.6' },
      { agentId: 'claude-code', modelId: 'made-up-model' },
      { agentId: 'codex', modelId: 'gpt-5.6' },
    ];
    for (const body of rejected) {
      const response = await alice.request('POST', '/chats', body);
      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({ code: 'unsupported_selection' });
    }
    // A client cannot choose the provider: it follows from the model.
    const spoofed = await alice.json<ChatView>('POST', '/chats', { agentId: 'claude-code', modelId: 'claude-haiku-5-5', providerId: 'openai' });
    expect(spoofed.providerId).toBe('anthropic');
    expect((await alice.request('POST', '/chats', { agentId: 7 })).status).toBe(400);
  });

  it('lists, opens, renames and deletes chats', async () => {
    const chat = await alice.createChat();
    expect((await alice.json<ChatView[]>('GET', '/chats')).map((item) => item.id)).toContain(chat.id);

    const opened = await alice.json<{ chat: ChatView; messages: unknown[]; activeTurn: unknown }>('GET', `/chats/${chat.id}`);
    expect(opened).toMatchObject({ chat: { id: chat.id, title: 'New chat' }, messages: [], activeTurn: null });

    expect(await alice.json<ChatView>('PATCH', `/chats/${chat.id}`, { title: 'Renamed' })).toMatchObject({ title: 'Renamed' });
    expect((await alice.request('PATCH', `/chats/${chat.id}`, { title: '   ' })).status).toBe(400);
    expect((await alice.request('PATCH', `/chats/${chat.id}`, { title: 'x'.repeat(201) })).status).toBe(400);
    // The selection is fixed for the life of the chat.
    await alice.request('PATCH', `/chats/${chat.id}`, { title: 'Still renamed', modelId: 'gpt-5.6' });
    expect((await alice.json<{ chat: ChatView }>('GET', `/chats/${chat.id}`)).chat).toMatchObject({ title: 'Still renamed', modelId: 'claude-sonnet-5-5' });

    expect((await alice.request('DELETE', `/chats/${chat.id}`)).status).toBe(204);
    expect((await alice.request('GET', `/chats/${chat.id}`)).status).toBe(404);
    expect((await alice.request('DELETE', `/chats/${chat.id}`)).status).toBe(404);
  });

  it("hides one user's chats, turns and streams from another", async () => {
    const chat = await alice.createChat();
    const turn = await alice.send(chat.id, 'hello');
    const turnId = turn.headers.get('x-turn-id') ?? '';
    await turn.text();

    expect(await bob.json<ChatView[]>('GET', '/chats')).toEqual([]);
    const attempts: Array<[string, string, unknown?]> = [
      ['GET', `/chats/${chat.id}`],
      ['PATCH', `/chats/${chat.id}`, { title: 'taken over' }],
      ['DELETE', `/chats/${chat.id}`],
      ['POST', `/chats/${chat.id}/turns`, { message: { id: 'm-bob', text: 'run this' } }],
      ['GET', `/chats/${chat.id}/stream`],
      ['POST', `/chats/${chat.id}/turns/${turnId}/stop`],
      ['POST', `/chats/${chat.id}/turns/${turnId}/answer`, { toolCallId: 'x', output: 'y' }],
      ['GET', '/chats/not-a-uuid'],
    ];
    for (const [method, path, body] of attempts) {
      const response = await bob.request(method, path, body);
      expect([method, path, response.status]).toEqual([method, path, 404]);
    }
    // Bob cannot reach Alice's turn through a chat of his own either.
    const own = await bob.createChat();
    expect((await bob.request('POST', `/chats/${own.id}/turns/${turnId}/stop`)).status).toBe(404);
    expect((await bob.request('POST', `/chats/${own.id}/turns/${turnId}/answer`, { toolCallId: 'x', output: 'y' })).status).toBe(404);
    // Alice's chat is untouched.
    expect((await alice.json<{ chat: ChatView; messages: unknown[] }>('GET', `/chats/${chat.id}`))).toMatchObject({ chat: { title: 'New chat' } });
  });

  it('keeps chats and messages across an API restart', async () => {
    const chat = await alice.createChat();
    await (await alice.send(chat.id, 'remember this')).text();
    const before = await alice.json<{ messages: unknown[] }>('GET', `/chats/${chat.id}`);
    expect(before.messages).toHaveLength(2);

    const port = new URL(api.url).port;
    await api.close();
    api = await startApi(config, new ScriptedRunner());
    expect(new URL(api.url).port).not.toBe(port);
    const restarted = new TestUser(api.url);
    // The session cookie survives too: it is stored hashed in PostgreSQL.
    Object.assign(restarted, { cookie: (alice as unknown as { cookie: string }).cookie });
    const text = await (await restarted.request('GET', `/chats/${chat.id}`)).text();
    seen.push(text);
    expect((JSON.parse(text) as { messages: unknown[] }).messages).toEqual(before.messages);
  });

  it('never returns the provider credential', () => {
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.join('\n')).not.toContain(TEST_API_KEY);
  });
});
