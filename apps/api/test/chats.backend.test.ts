import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Sessions } from '../src/auth/principal.js';
import { resetTestData, startApi, type TestApi, testConfig, TEST_API_KEY, TestUser, until } from './support/backend.js';
import { ScriptedRunner } from './support/scripted-runner.js';

interface ChatView {
  id: string;
  title: string;
  agentId: string;
  providerId: string;
  modelId: string;
  profileId: string | null;
  updatedAt: string;
}

describe('sessions, agent selection and chats', () => {
  const config = testConfig();
  let api: TestApi;
  let alice: TestUser;
  let bob: TestUser;
  let runner: ScriptedRunner;
  const seen: string[] = [];

  beforeAll(async () => {
    await resetTestData(config);
    runner = new ScriptedRunner();
    api = await startApi(config, runner);
    alice = await TestUser.signIn(api.url);
    bob = await TestUser.signIn(api.url);
  });

  afterAll(async () => {
    await api.close();
  });

  it('gives a browser without a session no account and no cookie, and requires a session everywhere else', async () => {
    const response = await fetch(`${api.url}/api/session`, { method: 'POST' });
    expect(response.status).toBe(401);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await alice.json('POST', '/session')).toMatchObject({ role: 'user' });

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
    expect(agents.map((agent) => agent.id)).toEqual(['claude-code', 'opencode', 'codex']);
    const models = (id: string) => agents.find((agent) => agent.id === id)?.models ?? [];
    expect(models('claude-code').every((model) => model.id.startsWith('claude-') && model.available)).toBe(true);
    // The test configuration has an Anthropic credential and no OpenAI credential.
    expect(models('opencode').filter((model) => model.id.startsWith('gpt-')).every((model) => !model.available)).toBe(true);
    expect(models('opencode').some((model) => model.id.startsWith('claude-'))).toBe(true);
    expect(models('codex').map((model) => model.id)).toEqual(['gpt-5.6-sol', 'gpt-5.4-mini']);
  });

  it('creates a chat only for a combination the catalog allows', async () => {
    const created = await alice.json<ChatView>('POST', '/chats', { agentId: 'opencode', modelId: 'gpt-5.6-sol', title: '  Sales report  ' });
    expect(created).toMatchObject({ title: 'Sales report', agentId: 'opencode', providerId: 'openai', modelId: 'gpt-5.6-sol' });

    const rejected = [
      { agentId: 'claude-code', modelId: 'gpt-5.6-sol' },
      { agentId: 'claude-code', modelId: 'made-up-model' },
      { agentId: 'codex', modelId: 'claude-sonnet-5-5' },
      { agentId: 'made-up-agent', modelId: 'gpt-5.6-sol' },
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
    // A request renames or changes the selection, never half of each: this one changes nothing.
    expect((await alice.request('PATCH', `/chats/${chat.id}`, { title: 'Still renamed', modelId: 'gpt-5.6-sol' })).status).toBe(400);
    expect((await alice.json<{ chat: ChatView }>('GET', `/chats/${chat.id}`)).chat).toMatchObject({ title: 'Renamed', modelId: 'claude-sonnet-5-5' });

    expect((await alice.request('DELETE', `/chats/${chat.id}`)).status).toBe(204);
    expect((await alice.request('GET', `/chats/${chat.id}`)).status).toBe(404);
    expect((await alice.request('DELETE', `/chats/${chat.id}`)).status).toBe(404);
  });

  it('lets the owner change the agent and model of a chat, and nothing else of it', async () => {
    const profiles = await alice.json<Array<{ id: string; agentId: string; modelId: string }>>('GET', '/agents/profiles');
    const profile = profiles[0];
    if (profile === undefined) throw new Error('The test configuration offers no profile.');
    const chat = await alice.json<ChatView>('POST', '/chats', { agentId: profile.agentId, modelId: profile.modelId, profileId: profile.id });
    expect(chat.profileId).toBe(profile.id);
    // A finished turn, so the chat has a sandbox and an agent session to leave alone.
    await (await alice.send(chat.id, 'hello')).text();
    const kept = `select sandbox_id, agent_session, sandbox_provider_id, session_agent_id, session_model_id, sandbox_state, sandbox_used_at, title, kind
                  from chats where id = $1`;
    const before = (await api.database.query(kept, [chat.id])).rows[0];
    expect(before).toMatchObject({ sandbox_id: expect.any(String) as unknown });
    expect(before?.['agent_session']).not.toBeNull();

    // The same pair again changes nothing, the profile included.
    const same = await alice.json<ChatView>('PATCH', `/chats/${chat.id}`, { agentId: profile.agentId, modelId: profile.modelId });
    expect(same).toEqual({ ...chat, updatedAt: same.updatedAt });
    expect(same.profileId).toBe(profile.id);

    // Another agent on another provider. The provider follows from the model, never from the request.
    const switched = await alice.json<ChatView>('PATCH', `/chats/${chat.id}`, { agentId: 'codex', modelId: 'gpt-5.6-sol' });
    expect(switched).toMatchObject({ id: chat.id, agentId: 'codex', providerId: 'openai', modelId: 'gpt-5.6-sol', profileId: null });
    expect(Object.keys(switched).sort()).toEqual(Object.keys(chat).sort());
    expect((await alice.json<{ chat: ChatView }>('GET', `/chats/${chat.id}`)).chat).toEqual(switched);
    // The sandbox and the session are the turn lifecycle's to move on the next turn.
    expect((await api.database.query(kept, [chat.id])).rows[0]).toEqual(before);

    for (const body of [{ agentId: 'claude-code', modelId: 'gpt-5.6-sol' }, { agentId: 'codex', modelId: 'made-up-model' }, { agentId: 'made-up-agent', modelId: 'gpt-5.6-sol' }]) {
      const response = await alice.request('PATCH', `/chats/${chat.id}`, body);
      expect([body, response.status]).toEqual([body, 422]);
      expect(await response.json()).toMatchObject({ code: 'unsupported_selection' });
    }
    for (const body of [{ agentId: 'codex' }, { modelId: 'gpt-5.6-sol' }, { agentId: 'codex', modelId: 7 }, { agentId: 'codex', modelId: 'gpt-5.6-sol', providerId: 'anthropic' }, {}]) {
      expect([body, (await alice.request('PATCH', `/chats/${chat.id}`, body)).status]).toEqual([body, 400]);
    }
    expect((await alice.json<{ chat: ChatView }>('GET', `/chats/${chat.id}`)).chat).toEqual(switched);

    // Somebody else's chat does not exist for them, whatever they ask of it.
    const foreign = await bob.request('PATCH', `/chats/${chat.id}`, { agentId: 'opencode', modelId: 'gpt-5.6-sol' });
    expect(foreign.status).toBe(404);
    expect((await alice.request('PATCH', '/chats/not-a-uuid', { agentId: 'opencode', modelId: 'gpt-5.6-sol' })).status).toBe(404);
    expect((await alice.json<{ chat: ChatView }>('GET', `/chats/${chat.id}`)).chat).toEqual(switched);
  });

  it('refuses to change a chat to a model that is switched off or outside the route, as creating one is refused', async () => {
    await api.app.get(Sessions).createAdmin('chats-admin@example.test', 'a synthetic test password');
    const admin = await TestUser.signInAs(api.url, 'chats-admin@example.test', 'a synthetic test password');
    if (admin === undefined) throw new Error('The administrator could not sign in.');
    const chat = await alice.createChat();
    const haiku = { agentId: 'claude-code', modelId: 'claude-haiku-5-5' };
    const refused = async (body: unknown): Promise<void> => {
      const created = await alice.request('POST', '/chats', body);
      const changed = await alice.request('PATCH', `/chats/${chat.id}`, body);
      expect([created.status, changed.status]).toEqual([422, 422]);
      expect(await changed.json()).toEqual(await created.json());
    };

    await admin.json('PUT', '/admin/access', { ...haiku, enabled: false });
    try {
      await refused(haiku);
    } finally {
      await admin.json('PUT', '/admin/access', { ...haiku, enabled: true });
    }

    const routing = await admin.json<{ routes: { chat: { allowedAgents: string[] } } }>('GET', '/admin/routing');
    await admin.json('PUT', '/admin/routing/routes/chat', { ...routing.routes.chat, allowedAgents: ['claude-code'] });
    try {
      await refused({ agentId: 'codex', modelId: 'gpt-5.6-sol' });
    } finally {
      await admin.json('PUT', '/admin/routing/routes/chat', routing.routes.chat);
    }
    expect(await alice.json<ChatView>('PATCH', `/chats/${chat.id}`, haiku)).toMatchObject(haiku);
  });

  it('does not change the agent or model while the chat is running a turn or waiting for an answer', async () => {
    const chat = await alice.createChat();
    const codex = { agentId: 'codex', modelId: 'gpt-5.6-sol' };
    const held = runner.holding;
    const turn = await alice.send(chat.id, 'hold');
    try {
      await until(() => runner.holding === held + 1);
      const response = await alice.request('PATCH', `/chats/${chat.id}`, codex);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'turn_in_progress' });
      // Asking for what the chat already has changes nothing, so it is not refused.
      expect((await alice.request('PATCH', `/chats/${chat.id}`, { agentId: 'claude-code', modelId: 'claude-sonnet-5-5' })).status).toBe(200);
      // A rename is still allowed.
      expect((await alice.request('PATCH', `/chats/${chat.id}`, { title: 'Renamed while running' })).status).toBe(200);
    } finally {
      runner.release();
      await turn.text();
    }
    expect((await alice.json<{ chat: ChatView }>('GET', `/chats/${chat.id}`)).chat).toMatchObject({ agentId: 'claude-code', modelId: 'claude-sonnet-5-5' });

    const asking = await alice.send(chat.id, 'ask');
    const turnId = asking.headers.get('x-turn-id') ?? '';
    try {
      await until(async () => (await alice.json<{ activeTurn: { status: string } | null }>('GET', `/chats/${chat.id}`)).activeTurn?.status === 'awaiting_answer');
      expect((await alice.request('PATCH', `/chats/${chat.id}`, codex)).status).toBe(409);
    } finally {
      await alice.request('POST', `/chats/${chat.id}/turns/${turnId}/stop`);
      await asking.text();
    }
    await until(async () => (await alice.json<{ activeTurn: unknown }>('GET', `/chats/${chat.id}`)).activeTurn === null);
    expect(await alice.json<ChatView>('PATCH', `/chats/${chat.id}`, codex)).toMatchObject(codex);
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
      ['PATCH', `/chats/${chat.id}`, { agentId: 'opencode', modelId: 'claude-sonnet-5-5' }],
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
