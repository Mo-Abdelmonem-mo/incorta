import type { UIMessage, UIMessageChunk } from 'ai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HarnessAgentRunner } from '../src/turns/harness-agent-runner.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, textOf, until } from './support/backend.js';
import { credentialRules, NO_POOL, sandboxes, sh } from './support/sandbox.js';
import { ASK, LONG, LONG_ANSWER, REPLY, run, ScriptedProvider, STAND_INS, THINK, THINK_REASONING } from './support/scripted-provider.js';

/**
 * Reasoning, a stop and a question with the real OpenCode and Codex CLIs, each in one real
 * sandbox. The model provider is a local script that speaks each provider's own event format, so
 * nothing here calls Anthropic or OpenAI. Claude Code has the same cases in the other
 * `agent-` files.
 */
const ANTHROPIC_CANARY = `canary-anthropic-${crypto.randomUUID()}`;
const OPENAI_CANARY = `canary-openai-${crypto.randomUUID()}`;
/** Long enough that no later request can be one that was only on its way when the turn was stopped. */
const QUIET_MS = 3000;
/** How many processes in the sandbox are the `sleep` this file has an agent run. The sandbox has others of its own. */
const COMMAND_RUNNING = 'pgrep -fxc "sleep 61" || true';

interface Question {
  toolCallId: string;
  input: { questions: Array<{ id: string; question: string; options: Array<{ id: string; label: string }> }> };
}
interface OpenedChat {
  messages: UIMessage[];
  activeTurn: { id: string; status: string; pendingQuestion: Question | null } | null;
}

/** Reads a turn's stream as it arrives: `chunks` grows while the turn runs, and `ended` settles with the stream. */
function follow(response: Response): { chunks: UIMessageChunk[]; ended: Promise<void> } {
  const chunks: UIMessageChunk[] = [];
  const read = async (): Promise<void> => {
    const decoder = new TextDecoder();
    let rest = '';
    for await (const bytes of (response.body ?? []) as AsyncIterable<Uint8Array>) {
      const lines = (rest + decoder.decode(bytes, { stream: true })).split('\n\n');
      rest = lines.pop() ?? '';
      for (const line of lines) if (line.startsWith('data: {')) chunks.push(JSON.parse(line.slice('data: '.length)) as UIMessageChunk);
    }
  };
  return { chunks, ended: read() };
}

const AGENTS = [
  { name: 'OpenCode with Anthropic', agentId: 'opencode', modelId: 'claude-sonnet-5-5', asks: true },
  { name: 'OpenCode with OpenAI', agentId: 'opencode', modelId: 'gpt-5.4-mini', asks: true },
  { name: 'Codex', agentId: 'codex', modelId: 'gpt-5.4-mini', asks: false },
];

describe('reasoning, stopping and questions through the harness, with a scripted provider', () => {
  const config = testConfig({ ANTHROPIC_API_KEY: ANTHROPIC_CANARY, OPENAI_API_KEY: OPENAI_CANARY, OPENAI_SPEND_LIMIT_USD: '5' });
  const provider = new ScriptedProvider();
  let api: TestApi;
  let user: TestUser;
  const chatIds: string[] = [];

  beforeAll(async () => {
    await provider.start();
    await resetTestData(config);
    api = await startApi(config, new HarnessAgentRunner(sandboxes, config, STAND_INS, NO_POOL));
    user = await TestUser.signIn(api.url);
  });

  afterAll(async () => {
    for (const chatId of chatIds) await user.request('DELETE', `/chats/${chatId}`);
    await api.close();
    await provider.stop();
  });

  const open = (chatId: string): Promise<OpenedChat> => user.json<OpenedChat>('GET', `/chats/${chatId}`);
  const answerOf = async (chatId: string): Promise<UIMessage['parts']> => {
    const message = (await open(chatId)).messages.at(-1);
    return message?.role === 'assistant' ? message.parts : [];
  };
  const textIn = (parts: UIMessage['parts']): string => parts.map((part) => (part.type === 'text' ? part.text : '')).join('');
  const sandboxOf = async (chatId: string): Promise<string> =>
    (await api.database.query<{ sandbox_id: string }>('select sandbox_id from chats where id = $1', [chatId])).rows[0]?.sandbox_id ?? '';

  const inSandbox = async (chatId: string, command: string): Promise<string> => {
    const session = await sandboxes.attach(await sandboxOf(chatId));
    try {
      return await sh(session, command);
    } finally {
      await session.close();
    }
  };

  /** What every stopped turn leaves: the turn cancelled, no credential rule, and an agent that asks the model nothing more. */
  const expectStopped = async (chatId: string, turnId: string, requestsAtStop: number): Promise<void> => {
    expect((await open(chatId)).activeTurn).toBeNull();
    const turn = await api.database.query<{ status: string }>('select status from turns where id = $1', [turnId]);
    expect(turn.rows).toEqual([{ status: 'cancelled' }]);
    expect(await credentialRules(await sandboxOf(chatId))).toEqual({ credentials: [], bindings: [] });
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
    expect(provider.modelRequests().length).toBe(requestsAtStop);
  };

  describe.each(AGENTS)('$name', ({ agentId, modelId, asks }) => {
    let chatId = '';

    const expectReasonedAnswer = async (): Promise<void> => {
      const chunks = await readStream(await user.send(chatId, `${THINK} Say hello.`));
      expect(chunks.at(-1)).toEqual({ type: 'finish' });
      const types = chunks.map((chunk) => chunk.type);
      expect(chunks.flatMap((chunk) => (chunk.type === 'reasoning-delta' ? [chunk.delta] : [])).join('')).toBe(THINK_REASONING);
      // A part of its own that is over before the answer begins.
      expect(types.filter((type) => type === 'reasoning-start' || type === 'reasoning-end')).toEqual(['reasoning-start', 'reasoning-end']);
      expect(types.indexOf('reasoning-end')).toBeLessThan(types.indexOf('text-start'));
      expect(textOf(chunks)).toBe(REPLY);
      expect((await answerOf(chatId)).filter((part) => part.type !== 'step-start')).toMatchObject([
        { type: 'reasoning', text: THINK_REASONING, state: 'done' },
        { type: 'text', text: REPLY, state: 'done' },
      ]);
    };

    it('streams the reasoning before the answer, and saves both', async () => {
      chatId = (await user.createChat(agentId, modelId)).id;
      chatIds.push(chatId);
      await expectReasonedAnswer();
    });

    if (asks) it('asks the user a question, holds it across a reconnect, and continues with the answer', async () => {
      const sent = await user.send(chatId, `${ASK} Pick a colour.`);
      await until(async () => (await open(chatId)).activeTurn?.status === 'awaiting_answer', 60_000);
      // The browser goes away and comes back while the question is open.
      await sent.body?.cancel();
      const { activeTurn } = await open(chatId);
      const rejoined = await user.request('GET', `/chats/${chatId}/stream`);
      expect(rejoined.headers.get('x-turn-id')).toBe(activeTurn?.id);
      const pending = activeTurn?.pendingQuestion;
      const question = pending?.input.questions[0];
      expect(question).toMatchObject({ question: 'Which colour should the button be?', options: [{ label: 'Blue' }, { label: 'Green' }] });
      expect(await credentialRules(await sandboxOf(chatId))).toEqual({ credentials: [], bindings: [] });

      const before = provider.modelRequests().length;
      const output = { action: 'answered', answers: { [question?.id ?? '']: { optionIds: [question?.options[1]?.id] } } };
      expect((await user.request('POST', `/chats/${chatId}/turns/${activeTurn?.id ?? ''}/answer`, { toolCallId: pending?.toolCallId, output })).status).toBe(204);

      const chunks = await readStream(rejoined);
      expect(chunks.at(-1)).toEqual({ type: 'finish' });
      expect(chunks.filter((chunk) => chunk.type === 'tool-input-available')).toMatchObject([{ toolCallId: pending?.toolCallId, toolName: 'askUserQuestions' }]);
      expect(chunks.filter((chunk) => chunk.type === 'tool-output-available')).toEqual([{ type: 'tool-output-available', toolCallId: pending?.toolCallId, output }]);
      expect(textOf(chunks)).toBe('Thanks, noted.');
      // One more request, and the tool result in it is the option the user chose.
      const continued = provider.modelRequests().slice(before);
      expect(continued).toHaveLength(1);
      const { messages, input } = JSON.parse(continued[0]?.body ?? '{}') as { messages?: unknown[]; input?: unknown[] };
      const result = JSON.stringify((messages ?? input)?.at(-1));
      expect(result).toMatch(/"type":"(tool_result|function_call_output)"/);
      expect(result).toContain('Green');
      expect(await answerOf(chatId)).toContainEqual(expect.objectContaining({ toolCallId: pending?.toolCallId, state: 'output-available', output }));
      expect(await credentialRules(await sandboxOf(chatId))).toEqual({ credentials: [], bindings: [] });
    });

    it('stops mid-stream, keeps the partial answer and leaves no credential behind', async () => {
      const stream = await user.send(chatId, `${LONG} Tell me a long story.`);
      const turnId = stream.headers.get('x-turn-id') ?? '';
      await until(async () => textIn(await answerOf(chatId)).includes('word-5 '), 60_000);
      // The turn did hold a credential until it was stopped.
      expect((await credentialRules(await sandboxOf(chatId))).bindings).not.toEqual([]);
      const requests = provider.modelRequests().length;
      expect((await user.request('POST', `/chats/${chatId}/turns/${turnId}/stop`)).status).toBe(204);

      const chunks = await readStream(stream);
      expect(chunks.at(-1)).toEqual({ type: 'abort' });
      const partial = textOf(chunks);
      expect(LONG_ANSWER.startsWith(partial)).toBe(true);
      expect(partial).toContain('word-5 ');
      expect(partial.length).toBeLessThan(LONG_ANSWER.length);
      expect(textIn(await answerOf(chatId))).toBe(partial);
      await expectStopped(chatId, turnId, requests);
    });

    it('stops in the middle of a tool call, and asks the model nothing more', async () => {
      const stream = await user.send(chatId, `Do this. ${run('sleep 61; echo late > /workspace/late.txt')}`);
      const turnId = stream.headers.get('x-turn-id') ?? '';
      const live = follow(stream);
      await until(async () => (await inSandbox(chatId, COMMAND_RUNNING)) !== '0', 60_000);
      // The user sees the call while it runs.
      await until(() => live.chunks.some((chunk) => chunk.type === 'tool-input-available'), 10_000);
      const requests = provider.modelRequests().length;
      expect((await user.request('POST', `/chats/${chatId}/turns/${turnId}/stop`)).status).toBe(204);

      await live.ended;
      expect(live.chunks.at(-1)).toEqual({ type: 'abort' });
      expect(textOf(live.chunks)).toBe('');
      // The call is kept with the message, as one that never had a result.
      const calls = (await answerOf(chatId)).filter((part) => part.type.startsWith('tool-'));
      expect(calls).toHaveLength(1);
      expect(JSON.stringify(calls)).toContain('sleep 61');
      expect(calls).not.toMatchObject([{ state: 'output-available' }]);
      await expectStopped(chatId, turnId, requests);
    });

    it('left nothing of the stopped command running in the sandbox', async () => {
      expect(await inSandbox(chatId, COMMAND_RUNNING)).toBe('0');
      expect(await inSandbox(chatId, 'ls /workspace/late.txt 2>/dev/null | wc -l')).toBe('0');
    });

    it('answers the next message after both stops', async () => {
      await expectReasonedAnswer();
    }, 30_000);
  });
});
