import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Sessions } from '../src/auth/principal.js';
import { HarnessAgentRunner } from '../src/turns/harness-agent-runner.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, textOf, until } from './support/backend.js';
import { credentialRules, NO_POOL, sandboxes, sh } from './support/sandbox.js';
import { ASK, REPLY, run, RUN_DONE, ScriptedProvider, SLOW, STAND_INS } from './support/scripted-provider.js';

/**
 * Codex through the pinned harness adapter: the real Codex CLI in a real sandbox. Only the model
 * provider is a local script, so nothing here calls OpenAI and nothing here is evidence of what
 * the live service does.
 */
const OPENAI_CANARY = `canary-openai-${crypto.randomUUID()}`;
const ADMIN_EMAIL = 'codex-admin@example.test';
const ADMIN_PASSWORD = 'a synthetic test password';
const MINI = 'gpt-5.4-mini';

interface Usage {
  id: string;
  status: string;
  errorCode: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  runtime: { effort: string | null; attempts: Array<{ agentId: string; modelId: string; result: string; reason: string | null; providerStatus?: number }> } | null;
}

describe('Codex through the harness, with a scripted provider', () => {
  const config = testConfig({ OPENAI_API_KEY: OPENAI_CANARY, OPENAI_SPEND_LIMIT_USD: '5' });
  const provider = new ScriptedProvider();
  let api: TestApi;
  let admin: TestUser;
  let user: TestUser;
  let defaultRoute: Record<string, unknown>;
  const chatIds: string[] = [];

  const createChat = async (): Promise<string> => {
    const { id } = await user.createChat('codex', MINI);
    chatIds.push(id);
    return id;
  };
  const lastUsage = async (chatId: string): Promise<Usage> => {
    const last = (await user.json<Usage[]>('GET', `/chats/${chatId}/turns`)).at(-1);
    if (last === undefined) throw new Error('The chat has no turn.');
    return last;
  };
  const finished = async (chatId: string): Promise<Usage> => {
    await until(async () => (await lastUsage(chatId)).status !== 'running', 30_000);
    return lastUsage(chatId);
  };
  const sandboxOf = async (chatId: string): Promise<string> =>
    (await api.database.query<{ sandbox_id: string }>('select sandbox_id from chats where id = $1', [chatId])).rows[0]?.sandbox_id ?? '';

  beforeAll(async () => {
    await provider.start();
    await resetTestData(config);
    api = await startApi(config, new HarnessAgentRunner(sandboxes, config, STAND_INS, NO_POOL));
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const signedIn = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
    if (signedIn === undefined) throw new Error('The administrator could not sign in.');
    admin = signedIn;
    user = await TestUser.signIn(api.url);
    defaultRoute = (await admin.json<{ routes: { chat: Record<string, unknown> } }>('GET', '/admin/routing')).routes.chat;
  });

  afterAll(async () => {
    for (const chatId of chatIds) await user.request('DELETE', `/chats/${chatId}`);
    await api.close();
    await provider.stop();
  });

  it('runs a turn end to end, with the credential added outside the sandbox, and continues the session on a follow-up', async () => {
    const id = await createChat();
    expect(textOf(await readStream(await user.send(id, 'Say hello.')))).toBe(REPLY);
    const first = await finished(id);
    expect(first.status).toBe('completed');
    expect((first.inputTokens ?? 0) + (first.outputTokens ?? 0)).toBeGreaterThan(0);
    const requests = provider.modelRequests();
    expect(requests.every((request) => request.path === '/v1/responses' && request.model === MINI)).toBe(true);
    expect(new Set(requests.map((request) => request.credential))).toEqual(new Set([`Bearer ${OPENAI_CANARY}`]));
    // The key is nowhere in the sandbox: not in a file, not in the environment of a process.
    const session = await sandboxes.attach(await sandboxOf(id));
    expect(await sh(session, `grep -rl '${OPENAI_CANARY}' /workspace /home/node /tmp 2>/dev/null | wc -l`)).toBe('0');
    expect(await sh(session, `cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n' | grep -c '${OPENAI_CANARY}' || true`)).toBe('0');
    await session.close();

    const sandboxId = await sandboxOf(id);
    const before = requests.at(-1)?.messages ?? 0;
    expect(textOf(await readStream(await user.send(id, 'And again.')))).toBe(REPLY);
    expect((await finished(id)).status).toBe('completed');
    // Same sandbox, and the model is sent the earlier exchange by Codex's own session.
    expect(await sandboxOf(id)).toBe(sandboxId);
    expect(provider.modelRequests().at(-1)?.messages ?? 0).toBeGreaterThan(before);
  });

  it('asks the user a question, keeps the credential away while it waits, and continues with the answer', async () => {
    const id = await createChat();
    const stream = await user.send(id, `${ASK} Pick a colour.`);
    interface Opened {
      activeTurn: { id: string; status: string; pendingQuestion: { toolCallId: string; input: unknown } | null } | null;
      messages: Array<{ parts: unknown[] }>;
    }
    await until(async () => (await user.json<Opened>('GET', `/chats/${id}`)).activeTurn?.status === 'awaiting_answer', 60_000);
    const { activeTurn } = await user.json<Opened>('GET', `/chats/${id}`);
    const toolCallId = activeTurn?.pendingQuestion?.toolCallId;
    expect(JSON.stringify(activeTurn?.pendingQuestion?.input)).toContain('Which colour should the button be?');
    expect(await credentialRules(await sandboxOf(id))).toEqual({ credentials: [], bindings: [] });

    const answer = { action: 'answered', answers: { colour: { optionIds: ['blue'] } } };
    expect((await user.request('POST', `/chats/${id}/turns/${activeTurn?.id}/answer`, { toolCallId, output: answer })).status).toBe(204);
    const chunks = await readStream(stream);
    expect(textOf(chunks)).toContain('Thanks, noted.');
    expect((await finished(id)).status).toBe('completed');
    // The model was sent the user's choice, and the conversation keeps it once.
    expect(provider.modelRequests().at(-1)?.body).toContain('blue');
    expect(chunks.filter((chunk) => chunk.type === 'tool-output-available' && chunk.toolCallId === toolCallId)).toEqual([{ type: 'tool-output-available', toolCallId, output: answer }]);
    expect((await user.json<Opened>('GET', `/chats/${id}`)).messages.at(-1)?.parts).toContainEqual(expect.objectContaining({ toolCallId, state: 'output-available', output: answer }));
  });

  it('runs a shell command the model asks for, inside the sandbox, as the sandbox user', async () => {
    const id = await createChat();
    const chunks = await readStream(await user.send(id, `Do this. ${run('id -u > /workspace/who.txt && echo ran-as-$(id -u)')}`));
    expect(textOf(chunks)).toBe(RUN_DONE);
    expect(chunks.some((chunk) => chunk.type === 'tool-input-available')).toBe(true);
    const file = await user.request('GET', `/chats/${id}/files/content?path=who.txt`);
    expect(await file.text()).toContain('1000');
  });

  it('passes the effort an administrator set to the model request, and refuses the settings Codex has none for', async () => {
    await admin.json('PUT', '/admin/routing/routes/chat', { ...defaultRoute, allowedAgents: ['codex'], effort: 'high' });
    const id = await createChat();
    const before = provider.modelRequests().length;
    expect(textOf(await readStream(await user.send(id, 'Say hello.')))).toBe(REPLY);
    const turn = await finished(id);
    expect(turn.runtime?.effort).toBe('high');
    const bodies = provider.modelRequests().slice(before).map((request) => JSON.parse(request.body) as { reasoning?: { effort?: string } });
    expect(bodies.length).toBeGreaterThan(0);
    expect(bodies.every((body) => body.reasoning?.effort === 'high')).toBe(true);
    for (const setting of [{ maxOutputTokens: 2048 }, { providerRetries: 0 }, { effort: 'max' }]) {
      const refused = await admin.request('PUT', '/admin/routing/routes/chat', { ...defaultRoute, allowedAgents: ['codex'], ...setting });
      expect([Object.keys(setting)[0], refused.status, ((await refused.json()) as { code: string }).code]).toEqual([Object.keys(setting)[0], 422, 'unsupported_parameter']);
    }
    await admin.json('PUT', '/admin/routing/routes/chat', defaultRoute);
  });

  it('reports an outage of the provider as one, and the chat works again afterwards', async () => {
    const id = await createChat();
    provider.down.add(MINI);
    const response = await user.send(id, 'Say hello.');
    const chunks = await readStream(response);
    await until(async () => (await lastUsage(id)).status !== 'running', 200_000);
    provider.down.delete(MINI);
    const turn = await lastUsage(id);
    expect([turn.status, textOf(chunks)]).toEqual(['failed', '']);
    expect(turn.runtime?.attempts).toEqual([{ agentId: 'codex', modelId: MINI, result: 'failed', reason: 'provider_unavailable', providerStatus: 503 }]);
    expect(turn.errorCode).toBe('provider_unavailable');
    expect(textOf(await readStream(await user.send(id, 'Say hello.')))).toBe(REPLY);
    expect((await finished(id)).status).toBe('completed');
  }, 300_000);

  it('stops when the user stops it', async () => {
    const id = await createChat();
    const response = await user.send(id, `${SLOW} Say hello slowly.`);
    await until(async () => (await lastUsage(id)).status === 'running' && provider.modelRequests().some((request) => request.body.includes(SLOW)), 60_000);
    const running = await lastUsage(id);
    expect((await user.request('POST', `/chats/${id}/turns/${running.id}/stop`)).ok).toBe(true);
    await readStream(response);
    expect((await finished(id)).status).toBe('cancelled');
    // The chat is usable afterwards.
    expect(textOf(await readStream(await user.send(id, 'Say hello.')))).toBe(REPLY);
  });
});
