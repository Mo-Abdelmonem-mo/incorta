import { SandboxApiException } from '@alibaba-group/opensandbox';
import type { UIMessage } from 'ai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HarnessAgentRunner } from '../src/turns/harness-agent-runner.js';
import { dumpTestRedis, readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, textOf, until } from './support/backend.js';
import { countInSandbox, credentialRules, infrastructureLogs, NO_POOL, sandboxes } from './support/sandbox.js';
import { ASK, REPLY, ScriptedProvider, SLOW, STAND_INS } from './support/scripted-provider.js';

/**
 * The real API, the real harness and the real agent CLIs in real sandboxes. Only the model
 * provider is replaced, by a local script, so nothing here calls Anthropic or OpenAI and
 * nothing here is evidence of a live provider integration.
 */
const ANTHROPIC_CANARY = `canary-anthropic-${crypto.randomUUID()}`;
const OPENAI_CANARY = `canary-openai-${crypto.randomUUID()}`;

interface OpenedChat {
  messages: UIMessage[];
  activeTurn: { id: string; status: string; pendingQuestion: { toolCallId: string; input: unknown } | null } | null;
}
const messageText = (message: UIMessage | undefined): string =>
  (message?.parts ?? []).map((part) => (part.type === 'text' ? part.text : '')).join('');

describe('agent turns through the harness, with a scripted provider', () => {
  const config = testConfig({
    ANTHROPIC_API_KEY: ANTHROPIC_CANARY,
    OPENAI_API_KEY: OPENAI_CANARY,
    OPENAI_SPEND_LIMIT_USD: '5',
  });
  const provider = new ScriptedProvider();
  const newRunner = () => new HarnessAgentRunner(sandboxes, config, STAND_INS, NO_POOL);
  let api: TestApi;
  let user: TestUser;
  const chatIds: string[] = [];

  const sandboxOf = async (chatId: string): Promise<string> =>
    (await api.database.query<{ sandbox_id: string }>('select sandbox_id from chats where id = $1', [chatId])).rows[0]?.sandbox_id ?? '';
  const createChat = async (agentId: string, modelId: string): Promise<string> => {
    const { id } = await user.createChat(agentId, modelId);
    chatIds.push(id);
    return id;
  };

  beforeAll(async () => {
    await provider.start();
    await resetTestData(config);
    api = await startApi(config, newRunner());
    user = await TestUser.signIn(api.url);
  });

  afterAll(async () => {
    for (const chatId of chatIds) await user.request('DELETE', `/chats/${chatId}`);
    await api.close();
    await provider.stop();
  });

  describe('Claude Code', () => {
    let chatId: string;

    it('runs a turn end to end and records usage and cost', async () => {
      chatId = await createChat('claude-code', 'claude-sonnet-5-5');
      const chunks = await readStream(await user.send(chatId, 'Say hello.'));
      expect(textOf(chunks)).toBe(REPLY);
      expect(chunks[0]).toMatchObject({ type: 'start' });
      expect(chunks.at(-1)).toEqual({ type: 'finish' });

      const opened = await user.json<OpenedChat>('GET', `/chats/${chatId}`);
      expect(opened.messages.map((message) => [message.role, messageText(message)])).toEqual([
        ['user', 'Say hello.'],
        ['assistant', REPLY],
      ]);
      const turn = await api.database.query<Record<string, string | null>>('select * from turns where chat_id = $1', [chatId]);
      // The script reports 12 input and 7 output tokens: 12 x 2 + 7 x 10 millionths of a dollar.
      expect(turn.rows).toMatchObject([{ status: 'completed', input_tokens: '12', output_tokens: '7', usage_cost_microusd: '94', charged_microusd: '500000' }]);
      expect(Number(turn.rows[0]?.['reported_cost_microusd'])).toBeGreaterThan(0);
    });

    it('gave the provider the real credential, only on the model endpoint, and withdrew it afterwards', async () => {
      const modelCalls = provider.modelRequests();
      expect(modelCalls.length).toBeGreaterThan(0);
      for (const call of modelCalls) {
        expect([call.method, call.path, call.credential]).toEqual(['POST', '/v1/messages', ANTHROPIC_CANARY]);
      }
      // Whatever else the CLI sent carried no credential.
      for (const other of provider.requests.filter((request) => !modelCalls.includes(request))) {
        expect(other.credential ?? '').not.toContain(ANTHROPIC_CANARY);
      }
      expect(await credentialRules(await sandboxOf(chatId))).toEqual({ credentials: [], bindings: [] });
    });

    it('continues the same agent session in the same sandbox after an API restart', async () => {
      const sandboxId = await sandboxOf(chatId);
      const before = provider.modelRequests().length;
      await api.close();
      api = await startApi(config, newRunner());
      const cookie = (user as unknown as { cookie: string }).cookie;
      user = new TestUser(api.url);
      Object.assign(user, { cookie });

      expect(textOf(await readStream(await user.send(chatId, 'And again.')))).toBe(REPLY);
      expect(await sandboxOf(chatId)).toBe(sandboxId);
      // The follow-up request carried the first exchange: the agent resumed its conversation.
      const followUp = provider.modelRequests().slice(before).at(-1);
      expect(followUp?.messages).toBeGreaterThanOrEqual(3);
      expect(followUp?.body).toContain('Say hello.');
      expect(followUp?.credential).toBe(ANTHROPIC_CANARY);
    });

    it('stops mid-stream, keeps the partial answer and leaves no credential behind', async () => {
      const stream = await user.send(chatId, `${SLOW} Tell me a long story.`);
      const turnId = stream.headers.get('x-turn-id') ?? '';
      await until(async () => messageText((await user.json<OpenedChat>('GET', `/chats/${chatId}`)).messages.at(-1)).includes('Hello'), 60_000);
      expect((await user.request('POST', `/chats/${chatId}/turns/${turnId}/stop`)).status).toBe(204);

      const chunks = await readStream(stream);
      expect(chunks.at(-1)).toEqual({ type: 'abort' });
      const partial = textOf(chunks);
      expect(partial.length).toBeGreaterThan(0);
      expect(partial.length).toBeLessThan(`${REPLY} `.repeat(40).length);
      const opened = await user.json<OpenedChat>('GET', `/chats/${chatId}`);
      expect(messageText(opened.messages.at(-1))).toBe(partial);
      expect(opened.activeTurn).toBeNull();
      expect(await credentialRules(await sandboxOf(chatId))).toEqual({ credentials: [], bindings: [] });

      // No further model requests arrive once the turn is stopped.
      const settled = provider.modelRequests().length;
      await new Promise((resolve) => setTimeout(resolve, 3000));
      expect(provider.modelRequests().length).toBe(settled);
      // The chat still works.
      expect(textOf(await readStream(await user.send(chatId, 'Still there?')))).toBe(REPLY);
    });

    it('asks the user a question and continues with the answer', async () => {
      const stream = await user.send(chatId, `${ASK} Pick a colour.`);
      await until(async () => (await user.json<OpenedChat>('GET', `/chats/${chatId}`)).activeTurn?.status === 'awaiting_answer', 60_000);
      const { activeTurn } = await user.json<OpenedChat>('GET', `/chats/${chatId}`);
      expect(JSON.stringify(activeTurn?.pendingQuestion?.input)).toContain('Which colour should the button be?');
      // While the turn waits for the user, the sandbox has no credential to spend.
      expect(await credentialRules(await sandboxOf(chatId))).toEqual({ credentials: [], bindings: [] });

      const answer = { action: 'answered', answers: { q1: { optionIds: [], freeform: 'Blue' } } };
      const posted = await user.request('POST', `/chats/${chatId}/turns/${activeTurn?.id}/answer`, {
        toolCallId: activeTurn?.pendingQuestion?.toolCallId,
        output: answer,
      });
      expect(posted.status).toBe(204);
      const chunks = await readStream(stream);
      expect(chunks.at(-1)).toEqual({ type: 'finish' });
      expect(textOf(chunks)).toContain('Thanks, noted.');
      // The answer is part of the conversation: once in the stream, and in the saved message.
      const toolCallId = activeTurn?.pendingQuestion?.toolCallId;
      expect(chunks.filter((chunk) => chunk.type === 'tool-output-available' && chunk.toolCallId === toolCallId)).toEqual([
        { type: 'tool-output-available', toolCallId, output: answer },
      ]);
      const saved = (await user.json<OpenedChat>('GET', `/chats/${chatId}`)).messages.at(-1)?.parts;
      expect(saved).toContainEqual(expect.objectContaining({ toolCallId, state: 'output-available', output: answer }));
    });

    it('copies an attached file into the workspace and tells the agent where it is', async () => {
      const uploaded = await user.request('POST', `/chats/${chatId}/attachments`, undefined, {
        'content-type': 'text/plain',
        'x-file-name': encodeURIComponent('brief notes.txt'),
      }, new TextEncoder().encode('the brief'));
      const file = (await uploaded.json()) as { id: string };
      const before = provider.modelRequests().length;
      const sent = await user.request('POST', `/chats/${chatId}/turns`, { message: { id: crypto.randomUUID(), text: 'Read my notes.', attachmentIds: [file.id] } });
      expect(textOf(await readStream(sent))).toBe(REPLY);

      const path = `/workspace/.attachments/${file.id.slice(0, 8)}-brief notes.txt`;
      const session = await sandboxes.resume(await sandboxOf(chatId), { allowedHosts: [] });
      try {
        expect(await session.readTextFile({ path })).toBe('the brief');
      } finally {
        await session.close();
      }
      expect(provider.modelRequests().slice(before).at(-1)?.body).toContain(path);
    });

    it('ends a turn at its deadline and withdraws the credential', async () => {
      await api.close();
      api = await startApi({ ...config, turns: { ...config.turns, maxSeconds: 8 } }, newRunner());
      const cookie = (user as unknown as { cookie: string }).cookie;
      user = new TestUser(api.url);
      Object.assign(user, { cookie });
      try {
        const chunks = await readStream(await user.send(chatId, `${SLOW} Take your time.`));
        expect(chunks.at(-1)).toEqual({ type: 'error', errorText: 'The turn ran longer than allowed and was stopped.' });
        const turn = await api.database.query<Record<string, string | null>>(
          'select status, error_code from turns where chat_id = $1 order by started_at desc limit 1',
          [chatId],
        );
        expect(turn.rows).toEqual([{ status: 'failed', error_code: 'deadline_exceeded' }]);
        expect(await credentialRules(await sandboxOf(chatId))).toEqual({ credentials: [], bindings: [] });
        const settled = provider.modelRequests().length;
        await new Promise((resolve) => setTimeout(resolve, 3000));
        expect(provider.modelRequests().length).toBe(settled);
      } finally {
        await api.close();
        api = await startApi(config, newRunner());
        user = new TestUser(api.url);
        Object.assign(user, { cookie });
      }
    });

    it('never exposed the credential to the sandbox, the database, the event log, any log or the client', async () => {
      const session = await sandboxes.resume(await sandboxOf(chatId), { allowedHosts: [] });
      try {
        expect(await countInSandbox(session, ANTHROPIC_CANARY)).toBe('0');
      } finally {
        await session.close();
      }
      const stored = await api.database.query<{ dump: string }>(
        `select (select string_agg(to_jsonb(chats)::text, '') from chats) || (select string_agg(to_jsonb(messages)::text, '') from messages)
           || (select string_agg(to_jsonb(turns)::text, '') from turns) as dump`,
      );
      expect(stored.rows[0]?.dump.length).toBeGreaterThan(500);
      expect(stored.rows[0]?.dump).not.toContain(ANTHROPIC_CANARY);
      expect(await (await user.request('GET', `/chats/${chatId}`)).text()).not.toContain(ANTHROPIC_CANARY);
      const events = await dumpTestRedis(config);
      expect(events.length).toBeGreaterThan(500);
      expect(events).not.toContain(ANTHROPIC_CANARY);
      // The sidecar that injected the credential, the OpenSandbox server, and this application.
      expect(await infrastructureLogs(await sandboxOf(chatId))).not.toContain(ANTHROPIC_CANARY);
      expect(api.logs.join('\n')).not.toContain(ANTHROPIC_CANARY);
    });
  });

  describe.each([
    { name: 'OpenCode with Anthropic', modelId: 'claude-sonnet-5-5', path: '/v1/messages', expected: ANTHROPIC_CANARY, other: OPENAI_CANARY },
    { name: 'OpenCode with OpenAI', modelId: 'gpt-5.4-mini', path: '/v1/responses', expected: `Bearer ${OPENAI_CANARY}`, other: ANTHROPIC_CANARY },
  ])('$name', ({ modelId, path, expected, other }) => {
    it('runs a turn end to end with only its own provider credential', async () => {
      const before = provider.requests.length;
      const chatId = await createChat('opencode', modelId);
      const chunks = await readStream(await user.send(chatId, 'Say hello.'));
      expect(chunks.at(-1)).toEqual({ type: 'finish' });
      expect(textOf(chunks)).toBe(REPLY);

      const calls = provider.requests.slice(before);
      const modelCalls = calls.filter((call) => call.path === path);
      // One request for the answer, and none to name the session.
      expect(modelCalls).toHaveLength(1);
      for (const call of modelCalls) expect([call.method, call.credential]).toEqual(['POST', expected]);
      expect(JSON.stringify(calls.map((call) => call.credential))).not.toContain(other);

      const sandboxId = await sandboxOf(chatId);
      expect(await credentialRules(sandboxId)).toEqual({ credentials: [], bindings: [] });
      const session = await sandboxes.resume(sandboxId, { allowedHosts: [] });
      try {
        expect(await countInSandbox(session, ANTHROPIC_CANARY)).toBe('0');
        expect(await countInSandbox(session, OPENAI_CANARY)).toBe('0');
      } finally {
        await session.close();
      }
      const logs = (await infrastructureLogs(sandboxId)) + api.logs.join('\n');
      expect(logs).not.toContain(ANTHROPIC_CANARY);
      expect(logs).not.toContain(OPENAI_CANARY);
    });
  });

  it('starts a fresh sandbox when the chat\'s sandbox no longer exists', async () => {
    const chatId = chatIds[0] ?? '';
    const lost = await sandboxOf(chatId);
    // Every turn so far restarted the sandbox's clock, so it is not about to be deleted mid-use.
    const expiresAt = (await sandboxes.inspect(lost))?.expiresAt?.getTime() ?? 0;
    expect(expiresAt - Date.now()).toBeGreaterThan((config.sandbox.timeoutSeconds - 300) * 1000);
    await sandboxes.destroy(lost);
    expect(await user.json('GET', `/chats/${chatId}/sandbox`)).toMatchObject({ status: 'none' });

    // The conversation in the database survives; the workspace files and the agent's own memory do not.
    expect(textOf(await readStream(await user.send(chatId, 'Are you back?')))).toBe(REPLY);
    const fresh = await sandboxOf(chatId);
    expect(fresh).not.toBe(lost);
    expect(await user.json('GET', `/chats/${chatId}/sandbox`)).toMatchObject({ status: 'ready' });
    expect((await user.json<OpenedChat>('GET', `/chats/${chatId}`)).messages[0]).toMatchObject({ role: 'user' });
  });

  it('destroys the sandbox when its chat is deleted', async () => {
    const chatId = chatIds.shift() ?? '';
    const sandboxId = await sandboxOf(chatId);
    expect(sandboxId).not.toBe('');
    expect((await user.request('DELETE', `/chats/${chatId}`)).status).toBe(204);
    const gone = await sandboxes.resume(sandboxId, { allowedHosts: [] }).catch((error: unknown) => error);
    expect(gone).toBeInstanceOf(SandboxApiException);
    expect(gone).toMatchObject({ statusCode: 404 });
  });
});
