import { createServer, connect, type Server, type Socket } from 'node:net';
import type { UIMessage } from 'ai';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TurnEvents } from '../src/turns/turn-events.js';
import {
  dumpTestRedis,
  readStream,
  resetTestData,
  startApi,
  type TestApi,
  testConfig,
  TEST_API_KEY,
  TestUser,
  textOf,
  until,
} from './support/backend.js';
import { ScriptedRunner } from './support/scripted-runner.js';

interface TurnRow {
  status: string;
  error_code: string | null;
  charged_microusd: string | null;
  usage_cost_microusd: string | null;
  input_tokens: string | null;
  pricing_version: string | null;
}
interface OpenedChat {
  messages: UIMessage[];
  activeTurn: { id: string; status: string; pendingQuestion: { toolCallId: string } | null } | null;
}

const messageText = (message: UIMessage | undefined): string =>
  (message?.parts ?? []).map((part) => (part.type === 'text' ? part.text : '')).join('');

describe('turn lifecycle with a scripted agent', () => {
  const config = testConfig();
  let api: TestApi;
  let runner: ScriptedRunner;
  let user: TestUser;

  const turns = async (chatId: string): Promise<TurnRow[]> =>
    (await api.database.query<TurnRow>('select * from turns where chat_id = $1 order by started_at', [chatId])).rows;
  const open = (chatId: string): Promise<OpenedChat> => user.json('GET', `/chats/${chatId}`);
  const isRunning = async (chatId: string): Promise<boolean> => (await open(chatId)).activeTurn !== null;

  beforeAll(async () => {
    await resetTestData(config);
    runner = new ScriptedRunner();
    api = await startApi(config, runner);
    user = await TestUser.signIn(api.url);
  });

  afterEach(() => {
    runner.release();
  });

  afterAll(async () => {
    await api.close();
  });

  it('streams a turn as ordered UI message chunks and records messages, usage and cost', async () => {
    const chat = await user.createChat();
    const response = await user.send(chat.id, 'hello');
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(response.headers.get('x-vercel-ai-ui-message-stream')).toBe('v1');
    const chunks = await readStream(response);
    expect(chunks.map((chunk) => chunk.type)).toEqual(['start', 'text-start', 'text-delta', 'text-end', 'finish']);
    expect(textOf(chunks)).toBe('turn 1: hello');

    const { messages, activeTurn } = await open(chat.id);
    expect(activeTurn).toBeNull();
    expect(messages.map((message) => [message.role, messageText(message)])).toEqual([
      ['user', 'hello'],
      ['assistant', 'turn 1: hello'],
    ]);
    // 1000 input and 500 output tokens of Claude Sonnet 5.5 at 2 and 10 USD per million.
    expect(await turns(chat.id)).toMatchObject([
      // 1000 input and 500 output tokens are priced at 0.007 USD; the turn is charged its 0.50 reservation.
      { status: 'completed', error_code: null, usage_cost_microusd: '7000', charged_microusd: '500000', input_tokens: '1000', pricing_version: '2026-12-21' },
    ]);
  });

  it('continues the same sandbox and agent session on a follow-up', async () => {
    const chat = await user.createChat();
    await readStream(await user.send(chat.id, 'first'));
    const second = await readStream(await user.send(chat.id, 'second'));
    expect(textOf(second)).toBe('turn 2: second');
    const [firstRun, secondRun] = runner.runs.slice(-2);
    expect(firstRun?.sandboxId).toBeUndefined();
    expect(secondRun?.sandboxId).toMatch(/^sandbox-/);
    expect(secondRun?.agentSession).toBe(1);
    expect(secondRun?.selection.model.id).toBe('claude-sonnet-5-5');
  });

  it('runs a repeated or simultaneous request only once', async () => {
    const chat = await user.createChat();
    const before = runner.runs.length;
    const [a, b] = await Promise.all([user.send(chat.id, 'once', 'request-1'), user.send(chat.id, 'once', 'request-1')]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const [first, second] = await Promise.all([readStream(a), readStream(b)]);
    expect(second).toEqual(first);
    // A late retry of the same request replays the finished turn instead of running it again.
    expect(await readStream(await user.send(chat.id, 'once', 'request-1'))).toEqual(first);
    expect(runner.runs.length - before).toBe(1);
    expect(await turns(chat.id)).toHaveLength(1);
    expect((await open(chat.id)).messages).toHaveLength(2);
  });

  it('rejects a second message while the chat is running a turn', async () => {
    const holding = runner.holding;
    const chat = await user.createChat();
    const held = await user.send(chat.id, 'hold');
    // Not merely recorded as running: `release` only opens the gate for a turn that has reached it.
    await until(() => runner.holding > holding);
    const second = await user.send(chat.id, 'another');
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ code: 'turn_in_progress' });
    runner.release();
    await readStream(held);
    expect((await open(chat.id)).messages).toHaveLength(2);
  });

  it('keeps the turn running when the browser disconnects, and replays it in order on reconnect', async () => {
    const holding = runner.holding;
    const chat = await user.createChat();
    const leaving = new AbortController();
    const first = await fetch(`${api.url}/api/chats/${chat.id}/turns`, {
      method: 'POST',
      signal: leaving.signal,
      headers: { 'content-type': 'application/json', cookie: (user as unknown as { cookie: string }).cookie },
      body: JSON.stringify({ message: { id: 'm1', text: 'hold' } }),
    });
    expect(first.status).toBe(200);
    leaving.abort();
    // Not merely recorded as running: `release` only opens the gate for a turn that has reached it.
    await until(() => runner.holding > holding);

    // A refresh, and a second tab, both rejoin from the beginning.
    const [tabOne, tabTwo] = await Promise.all([user.request('GET', `/chats/${chat.id}/stream`), user.request('GET', `/chats/${chat.id}/stream`)]);
    runner.release();
    const [one, two] = await Promise.all([readStream(tabOne), readStream(tabTwo)]);
    expect(textOf(one)).toBe('before after');
    expect(one.map((chunk) => chunk.type)).toEqual(['start', 'text-start', 'text-delta', 'text-end', 'text-start', 'text-delta', 'text-end', 'finish']);
    expect(two).toEqual(one);

    expect((await user.request('GET', `/chats/${chat.id}/stream`)).status).toBe(204);
    expect(await turns(chat.id)).toMatchObject([{ status: 'completed' }]);
  });

  it('stops a turn, keeps the partial answer and leaves other chats running', async () => {
    const [chat, other] = await Promise.all([user.createChat(), user.createChat()]);
    const holding = runner.holding;
    const otherStream = await user.send(other.id, 'hold');
    await until(() => runner.holding > holding);
    const stream = await user.send(chat.id, 'words:400');
    const turnId = stream.headers.get('x-turn-id') ?? '';
    await until(async () => messageText((await open(chat.id)).messages[1]).length > 0 || runner.runs.at(-1)?.abortSignal.aborted === true, 15_000);

    expect((await user.request('POST', `/chats/${chat.id}/turns/${turnId}/stop`)).status).toBe(204);
    const chunks = await readStream(stream);
    expect(chunks.at(-1)).toEqual({ type: 'abort' });
    const delivered = textOf(chunks);
    expect(delivered.length).toBeGreaterThan(0);
    expect(delivered.split(' ').length).toBeLessThan(400);

    // Stop returns only after the turn is recorded: the saved message is what was delivered.
    const { messages, activeTurn } = await open(chat.id);
    expect(activeTurn).toBeNull();
    expect(messageText(messages[1])).toBe(delivered);
    expect(await turns(chat.id)).toMatchObject([{ status: 'cancelled' }]);
    expect(runner.runs.at(-1)?.abortSignal.aborted).toBe(true);
    // Stopping again is harmless.
    expect((await user.request('POST', `/chats/${chat.id}/turns/${turnId}/stop`)).status).toBe(204);

    // The other chat was not affected and the stopped chat accepts a new message.
    expect(await isRunning(other.id)).toBe(true);
    runner.release();
    expect(textOf(await readStream(otherStream))).toBe('before after');
    expect(textOf(await readStream(await user.send(chat.id, 'again')))).toContain('again');
  });

  it('holds a question across a refresh and accepts exactly one answer', async () => {
    const chat = await user.createChat();
    const before = runner.runs.length;
    const stream = await user.send(chat.id, 'ask');
    await until(async () => (await open(chat.id)).activeTurn?.status === 'awaiting_answer');

    // After a refresh the question is still there, from the database and from the replayed stream.
    const { activeTurn } = await open(chat.id);
    const toolCallId = activeTurn?.pendingQuestion?.toolCallId ?? '';
    expect(toolCallId).toMatch(/^question-/);
    const answerPath = `/chats/${chat.id}/turns/${activeTurn?.id ?? ''}/answer`;

    expect((await user.request('POST', answerPath, { toolCallId: 'some-other-question', output: 'x' })).status).toBe(409);
    const answers = await Promise.all([
      user.request('POST', answerPath, { toolCallId, output: { answer: 'blue' } }),
      user.request('POST', answerPath, { toolCallId, output: { answer: 'green' } }),
    ]);
    expect(answers.map((response) => response.status).sort()).toEqual([204, 409]);
    const winner = answers[0].status === 204 ? 'blue' : 'green';

    const chunks = await readStream(stream);
    expect(chunks.map((chunk) => chunk.type)).toEqual(['start', 'tool-input-available', 'tool-output-available', 'text-start', 'text-delta', 'text-end', 'finish']);
    expect(textOf(chunks)).toBe(`answer={"answer":"${winner}"}`);
    expect((await user.request('POST', answerPath, { toolCallId, output: 'late' })).status).toBe(409);
    expect(runner.runs.length - before).toBe(1);
    expect(await turns(chat.id)).toMatchObject([{ status: 'completed' }]);
  });

  it('ends and records a stopped turn even when the agent never returns, and removes its sandbox', async () => {
    const chat = await user.createChat();
    const stream = await user.send(chat.id, 'stuck');
    const turnId = stream.headers.get('x-turn-id') ?? '';
    const holding = runner.holding;
    await until(() => Promise.resolve(runner.holding > holding));
    const sandboxId = (await api.database.query<{ sandbox_id: string }>('select sandbox_id from chats where id = $1', [chat.id])).rows[0]?.sandbox_id;

    expect((await user.request('POST', `/chats/${chat.id}/turns/${turnId}/stop`)).status).toBe(204);
    expect((await readStream(stream)).at(-1)).toEqual({ type: 'abort' });
    // No usage was reported, so the whole reservation is charged.
    expect(await turns(chat.id)).toMatchObject([{ status: 'cancelled', charged_microusd: '500000' }]);
    // The sandbox, with its credential rule, is gone, and the next turn starts in a fresh one.
    expect(runner.destroyed).toContain(sandboxId);
    expect(textOf(await readStream(await user.send(chat.id, 'unblocked')))).toContain('unblocked');
    expect(runner.runs.at(-1)).toMatchObject({ sandboxId: undefined, agentSession: undefined });
  }, 40_000);

  it('deletes a chat that is running a turn: the turn is stopped, kept for accounting, and the chat is gone', async () => {
    const chat = await user.createChat();
    const stream = await user.send(chat.id, 'hold');
    const turnId = stream.headers.get('x-turn-id') ?? '';
    const holding = runner.holding;
    await until(() => Promise.resolve(runner.holding > holding));

    expect((await user.request('DELETE', `/chats/${chat.id}`)).status).toBe(204);
    expect((await readStream(stream)).at(-1)).toEqual({ type: 'abort' });
    expect((await user.send(chat.id, 'too late')).status).toBe(404);
    const kept = await api.database.query<{ status: string; chat_id: string | null }>('select status, chat_id from turns where id = $1', [turnId]);
    expect(kept.rows).toEqual([{ status: 'cancelled', chat_id: null }]);
  });

  it('reports a failed turn without leaking the cause, keeps the partial answer and charges the reservation', async () => {
    const chat = await user.createChat();
    const chunks = await readStream(await user.send(chat.id, 'crash'));
    expect(chunks.at(-1)).toEqual({ type: 'error', errorText: 'The agent could not complete this turn.' });
    expect(JSON.stringify(chunks)).not.toContain('sk-not-a-real-key');
    const { messages } = await open(chat.id);
    expect(messageText(messages[1])).toBe('partial ');
    expect(JSON.stringify(messages)).not.toContain('sk-not-a-real-key');
    // The agent reported no usage, so the turn costs its full reservation.
    expect(await turns(chat.id)).toMatchObject([{ status: 'failed', error_code: 'agent_failed', charged_microusd: '500000', input_tokens: null }]);
    // The chat is not stuck.
    expect(textOf(await readStream(await user.send(chat.id, 'recovered')))).toContain('recovered');
  });

  it('does not put the provider credential in any stream, stored row, event log or application log', async () => {
    const tables = await api.database.query<{ dump: string }>(
      `select coalesce(string_agg(row_to_json(t)::text, ''), '') as dump from (
         select to_jsonb(chats) as j from chats union all select to_jsonb(messages) from messages
         union all select to_jsonb(turns) from turns) as t`,
    );
    expect(tables.rows[0]?.dump.length).toBeGreaterThan(1000);
    expect(tables.rows[0]?.dump).not.toContain(TEST_API_KEY);
    const eventLogs = await dumpTestRedis(config);
    expect(eventLogs.length).toBeGreaterThan(1000);
    expect(eventLogs).not.toContain(TEST_API_KEY);
    // The failed turn above was logged, without the text of the error that caused it.
    const logged = api.logs.join('\n');
    expect(logged).toMatch(/Turn .+ failed/);
    expect(logged).not.toContain(TEST_API_KEY);
    expect(logged).not.toContain('sk-not-a-real-key');
    // The runner did receive it: the check above is not vacuous.
    expect(runner.runs.every((run) => run.apiKey === TEST_API_KEY)).toBe(true);
  });
});

describe('limits', () => {
  it('refuses a turn that would exceed the provider budget, counting turns that are still running', async () => {
    const config = testConfig({ ANTHROPIC_SPEND_LIMIT_USD: '1.2', TURN_RESERVATION_USD: '0.5' });
    await resetTestData(config);
    const runner = new ScriptedRunner();
    const api = await startApi(config, runner);
    try {
      const user = await TestUser.signIn(api.url);
      const [a, b, c] = await Promise.all([user.createChat(), user.createChat(), user.createChat()]);
      // Two running turns reserve 1.00 of 1.20; a third reservation would reach 1.50.
      const first = await user.send(a.id, 'hold');
      const second = await user.send(b.id, 'hold');
      await until(() => runner.runs.length === 2);
      const third = await user.send(c.id, 'hello');
      expect(third.status).toBe(403);
      expect(await third.json()).toMatchObject({ code: 'spend_limit_reached' });
      expect(runner.runs).toHaveLength(2);

      // Finishing does not free the reservations: each turn stays charged 0.50 although its
      // reported usage is priced at 0.007, so the third turn still does not fit.
      runner.release();
      await Promise.all([readStream(first), readStream(second)]);
      expect((await user.send(c.id, 'hello')).status).toBe(403);
      expect(runner.runs).toHaveLength(2);
    } finally {
      runner.release();
      await api.close();
    }
  });

  it('never charges less than the reservation, however little usage the agent reports', async () => {
    const config = testConfig({ ANTHROPIC_SPEND_LIMIT_USD: '1.7', TURN_RESERVATION_USD: '0.5' });
    await resetTestData(config);
    const runner = new ScriptedRunner();
    const api = await startApi(config, runner);
    try {
      const user = await TestUser.signIn(api.url);
      const chat = await user.createChat();
      // An agent that under-reports: one token in, one out, and a reported cost of a millionth of a dollar.
      await readStream(await user.send(chat.id, 'usage:1:1'));
      // An agent whose reported usage is worth more than the reservation: 200k output tokens at 10 USD per million.
      await readStream(await user.send(chat.id, 'usage:0:200000'));
      const rows = await api.database.query<TurnRow & { reported_cost_microusd: string }>('select * from turns order by started_at');
      expect(rows.rows).toMatchObject([
        { usage_cost_microusd: '12', reported_cost_microusd: '1', charged_microusd: '500000' },
        { usage_cost_microusd: '2000000', charged_microusd: '2000000' },
      ]);
      // 2.50 is now charged against a limit of 1.70.
      expect((await user.send(chat.id, 'hello')).status).toBe(403);
    } finally {
      await api.close();
    }
  });

  it('grants exactly as many simultaneous reservations as the limit holds', async () => {
    const config = testConfig({ ANTHROPIC_SPEND_LIMIT_USD: '1.2', TURN_RESERVATION_USD: '0.5', MAX_ACTIVE_TURNS: '10' });
    await resetTestData(config);
    const runner = new ScriptedRunner();
    const api = await startApi(config, runner);
    try {
      const user = await TestUser.signIn(api.url);
      const chats = await Promise.all(Array.from({ length: 6 }, () => user.createChat()));
      const responses = await Promise.all(chats.map((chat) => user.send(chat.id, 'hold')));
      expect(responses.map((response) => response.status).sort()).toEqual([200, 200, 403, 403, 403, 403]);
      await until(() => runner.runs.length === 2);
      expect(runner.runs).toHaveLength(2);
      const reserved = await api.database.query<{ total: string }>('select sum(reserved_microusd) as total from turns');
      expect(reserved.rows[0]?.total).toBe('1000000');
      for (const response of responses) await response.body?.cancel();
    } finally {
      runner.release();
      await api.close();
    }
  });

  it('stops a turn that produces more output than the event log may hold', async () => {
    const config = testConfig();
    await resetTestData(config);
    const api = await startApi(config, new ScriptedRunner());
    try {
      const user = await TestUser.signIn(api.url);
      const chat = await user.createChat();
      const chunks = await readStream(await user.send(chat.id, 'flood'));
      expect(chunks.at(-1)).toEqual({ type: 'error', errorText: 'The turn produced more output than is allowed and was stopped.' });
      expect(chunks.length).toBeLessThan(50_010);
      const rows = await api.database.query<TurnRow>('select * from turns');
      expect(rows.rows).toMatchObject([{ status: 'failed', error_code: 'output_limit_exceeded' }]);
    } finally {
      await api.close();
    }
  }, 120_000);

  it('allows no spending when no limit is configured, and never falls back to another provider', async () => {
    const config = testConfig({ ANTHROPIC_SPEND_LIMIT_USD: '0', OPENAI_API_KEY: '' });
    await resetTestData(config);
    const runner = new ScriptedRunner();
    const api = await startApi(config, runner);
    try {
      const user = await TestUser.signIn(api.url);
      const anthropic = await user.createChat();
      const limited = await user.send(anthropic.id, 'hello');
      expect([limited.status, ((await limited.json()) as { code: string }).code]).toEqual([403, 'spend_limit_reached']);

      // OpenAI has no credential here. The Anthropic credential is not used in its place.
      const openai = await user.createChat('opencode', 'gpt-5.6-sol');
      const unconfigured = await user.send(openai.id, 'hello');
      expect([unconfigured.status, ((await unconfigured.json()) as { code: string }).code]).toEqual([409, 'provider_not_configured']);
      expect(runner.runs).toHaveLength(0);
      expect((await api.database.query('select 1 from turns')).rowCount).toBe(0);
    } finally {
      await api.close();
    }
  });

  it('never runs more turns at once than the limit when requests for two providers arrive together', async () => {
    const config = testConfig({ OPENAI_API_KEY: 'canary-backend-test-openai', OPENAI_SPEND_LIMIT_USD: '500', MAX_ACTIVE_TURNS: '3' });
    await resetTestData(config);
    const runner = new ScriptedRunner();
    const api = await startApi(config, runner);
    try {
      const user = await TestUser.signIn(api.url);
      const chats = await Promise.all(
        Array.from({ length: 12 }, (_, index) => (index % 2 === 0 ? user.createChat() : user.createChat('opencode', 'gpt-5.4-mini'))),
      );
      const responses = await Promise.all(chats.map((chat) => user.send(chat.id, 'hold')));
      expect(responses.map((response) => response.status).sort()).toEqual([200, 200, 200, ...Array<number>(9).fill(429)]);
      const running = await api.database.query<{ count: string }>(`select count(*) from turns where status = 'running'`);
      expect(running.rows[0]?.count).toBe('3');
      for (const response of responses) await response.body?.cancel();
    } finally {
      runner.release();
      await api.close();
    }
  });

  it('limits how many turns run at once and how long one may run', async () => {
    const config = testConfig({ MAX_ACTIVE_TURNS: '1', MAX_TURN_SECONDS: '1' });
    await resetTestData(config);
    const runner = new ScriptedRunner();
    const api = await startApi(config, runner);
    try {
      const user = await TestUser.signIn(api.url);
      const [a, b] = await Promise.all([user.createChat(), user.createChat()]);
      const held = await user.send(a.id, 'hold');
      await until(() => runner.runs.length === 1);
      const refused = await user.send(b.id, 'hello');
      expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([429, 'too_many_active_turns']);

      // Nobody releases the held turn: the deadline ends it.
      const chunks = await readStream(held);
      expect(chunks.at(-1)).toEqual({ type: 'error', errorText: 'The turn ran longer than allowed and was stopped.' });
      const rows = await api.database.query<TurnRow>('select * from turns');
      expect(rows.rows).toMatchObject([{ status: 'failed', error_code: 'deadline_exceeded' }]);
      expect(runner.runs[0]?.abortSignal.aborted).toBe(true);
    } finally {
      await api.close();
    }
  });

  it('does not let one account hold every place: its next turn waits, another account still gets one', async () => {
    const config = testConfig({ MAX_ACTIVE_TURNS: '4', MAX_ACTIVE_TURNS_PER_USER: '1' });
    await resetTestData(config);
    const runner = new ScriptedRunner();
    const api = await startApi(config, runner);
    try {
      const [greedy, other] = await Promise.all([TestUser.signIn(api.url), TestUser.signIn(api.url)]);
      const [a, b, c] = await Promise.all([greedy.createChat(), greedy.createChat(), other.createChat()]);
      const held = await greedy.send(a.id, 'hold');
      await until(() => runner.holding === 1);
      const refused = await greedy.send(b.id, 'hello');
      expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([429, 'too_many_own_turns']);
      expect((await api.database.query('select 1 from turns where chat_id = $1', [b.id])).rowCount).toBe(0);

      const allowed = await other.send(c.id, 'hello');
      expect(allowed.status).toBe(200);
      await readStream(allowed);

      // Once its own turn is over, the first account may start another.
      runner.release();
      await readStream(held);
      const next = await greedy.send(b.id, 'hello');
      expect(next.status).toBe(200);
      await readStream(next);
    } finally {
      runner.release();
      await api.close();
    }
  });
});

describe('recovery', () => {
  it('delivers the whole turn to a browser that reconnects before the turn has opened its event log', async () => {
    const config = testConfig();
    await resetTestData(config);
    const api = await startApi(config, new ScriptedRunner());
    const events = api.app.get(TurnEvents);
    const open = events.open.bind(events);
    const slowOpen = vi.spyOn(events, 'open').mockImplementation(async (turnId) => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      await open(turnId);
    });
    try {
      const user = await TestUser.signIn(api.url);
      const chat = await user.createChat();
      const sending = user.send(chat.id, 'hello');
      // The turn exists in the database but has no event log yet.
      await until(async () => (await api.database.query('select 1 from turns')).rowCount === 1);
      expect(slowOpen).toHaveBeenCalledTimes(1);
      const reconnected = await user.request('GET', `/chats/${chat.id}/stream`);
      expect(reconnected.status).toBe(200);
      const [replayed, original] = await Promise.all([readStream(reconnected), readStream(await sending)]);
      expect(replayed).toEqual(original);
      expect(textOf(replayed)).toContain('hello');
    } finally {
      slowOpen.mockRestore();
      await api.close();
    }
  });

  it('records a finished turn even when the first attempts to write its final state fail', async () => {
    const config = testConfig();
    await resetTestData(config);
    const api = await startApi(config, new ScriptedRunner());
    const query = api.database.query.bind(api.database);
    let failures = 0;
    const flaky = vi.spyOn(api.database, 'query').mockImplementation((text: string, values?: unknown[]) => {
      if (text.includes('update turns set status = $2') && failures < 2) {
        failures += 1;
        return Promise.reject(new Error('connection lost'));
      }
      return query(text, values);
    });
    try {
      const user = await TestUser.signIn(api.url);
      const chat = await user.createChat();
      expect(textOf(await readStream(await user.send(chat.id, 'hello')))).toContain('hello');
      expect(failures).toBe(2);
      const rows = await api.database.query<TurnRow>('select * from turns');
      expect(rows.rows).toMatchObject([{ status: 'completed', usage_cost_microusd: '7000' }]);
      // The chat was never left blocked by a turn stuck in "running".
      expect(textOf(await readStream(await user.send(chat.id, 'again')))).toContain('again');
    } finally {
      flaky.mockRestore();
      await api.close();
    }
  });

  it('marks a turn that lost its process as interrupted, revokes its credential and never re-runs it', async () => {
    const config = testConfig();
    await resetTestData(config);
    let runner = new ScriptedRunner();
    let api = await startApi(config, runner);
    const user = await TestUser.signIn(api.url);
    const chat = await user.createChat();
    await readStream(await user.send(chat.id, 'first'));
    const sandbox = await api.database.query<{ sandbox_id: string }>('select sandbox_id from chats where id = $1', [chat.id]);
    // A turn left behind by a process that died: still "running", with nobody running it.
    await api.database.query(
      `insert into turns (chat_id, owner_id, client_request_id, status, assistant_message_id, agent_id, provider_id, model_id, reserved_microusd)
       select id, owner_id, 'lost-request', 'running', 'lost-message', agent_id, provider_id, model_id, 500000 from chats where id = $1`,
      [chat.id],
    );
    await api.close();

    runner = new ScriptedRunner();
    api = await startApi(config, runner);
    try {
      const restarted = new TestUser(api.url);
      Object.assign(restarted, { cookie: (user as unknown as { cookie: string }).cookie });
      const rows = await api.database.query<TurnRow>(`select * from turns where client_request_id = 'lost-request'`);
      expect(rows.rows).toMatchObject([{ status: 'interrupted', error_code: 'api_stopping', charged_microusd: '500000' }]);
      expect(runner.revoked).toEqual([sandbox.rows[0]?.sandbox_id]);
      expect(runner.runs).toHaveLength(0);

      // The interruption is visible, the earlier messages are intact, and the chat is usable.
      expect((await restarted.request('GET', `/chats/${chat.id}/stream`)).status).toBe(204);
      expect((await restarted.json<OpenedChat>('GET', `/chats/${chat.id}`)).messages).toHaveLength(2);
      // Retrying the lost request replays its outcome; it does not run the agent again.
      const retried = await readStream(await restarted.send(chat.id, 'whatever', 'lost-request'));
      expect(retried.at(-1)).toMatchObject({ type: 'error' });
      expect(runner.runs).toHaveLength(0);
      expect(textOf(await readStream(await restarted.send(chat.id, 'next')))).toBe('turn 2: next');
    } finally {
      await api.close();
    }
  });

  it('saves what a running turn produced when the API shuts down', async () => {
    const config = testConfig();
    await resetTestData(config);
    const runner = new ScriptedRunner();
    const api = await startApi(config, runner);
    const user = await TestUser.signIn(api.url);
    const chat = await user.createChat();
    const stream = await user.send(chat.id, 'hold');
    await until(() => runner.holding === 1);
    const closing = api.close();
    const chunks = await readStream(stream).catch(() => []);
    await closing;

    const check = await startApi(config, new ScriptedRunner());
    try {
      const rows = await check.database.query<TurnRow>('select * from turns');
      expect(rows.rows).toMatchObject([{ status: 'interrupted', error_code: 'api_stopping' }]);
      const saved = await check.database.query<{ parts: Array<{ text?: string }> }>(`select parts from messages where role = 'assistant'`);
      expect(saved.rows[0]?.parts.map((part) => part.text).join('')).toBe('before ');
      expect(textOf(chunks)).toBe('before ');
      // Recorded by the shutdown itself, not by the next start-up's recovery.
      expect(chunks.at(-1)).toMatchObject({ type: 'error' });
    } finally {
      await check.close();
    }
  });
});

describe('Redis interruption', () => {
  // The API reaches Redis through this relay, so the test can cut the connection at will.
  let relay: Server;
  let sockets: Socket[] = [];
  const relayPort = 56_999;
  const realPort = Number(new URL(testConfig().redisUrl).port);

  const startRelay = async (): Promise<void> => {
    relay = createServer((client) => {
      const upstream = connect(realPort, '127.0.0.1');
      sockets.push(client, upstream);
      client.pipe(upstream).pipe(client);
      client.on('error', () => upstream.destroy());
      upstream.on('error', () => client.destroy());
    });
    await new Promise<void>((resolve) => relay.listen(relayPort, '127.0.0.1', resolve));
  };
  const cutRelay = async (): Promise<void> => {
    for (const socket of sockets) socket.destroy();
    sockets = [];
    await new Promise((resolve) => relay.close(resolve));
  };

  it('stops the agent when the stream is lost, keeps the partial answer, and recovers when Redis returns', async () => {
    await startRelay();
    const config = testConfig({ REDIS_PORT: String(relayPort) });
    await resetTestData(testConfig());
    const runner = new ScriptedRunner();
    const api = await startApi(config, runner);
    try {
      const user = await TestUser.signIn(api.url);
      const chat = await user.createChat();
      const stream = await user.send(chat.id, 'hold');
      await until(() => runner.holding === 1);

      await cutRelay();
      runner.release();
      await readStream(stream).catch(() => []);
      await until(async () => (await api.database.query(`select 1 from turns where status = 'failed'`)).rowCount === 1);

      // The agent was told to stop; it did not carry on unseen.
      expect(runner.runs[0]?.abortSignal.aborted).toBe(true);
      const rows = await api.database.query<TurnRow>('select * from turns');
      expect(rows.rows).toMatchObject([{ status: 'failed', error_code: 'stream_unavailable' }]);
      const opened = await user.json<OpenedChat>('GET', `/chats/${chat.id}`);
      expect(messageText(opened.messages[1])).toBe('before ');
      expect(((await (await fetch(`${api.url}/api/health`)).json()) as { checks: { redis: string } }).checks.redis).toBe('down');

      // While Redis is down a new turn is refused before the agent is started or anything is charged.
      const refused = await user.send(chat.id, 'while down');
      expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([503, 'stream_unavailable']);
      expect(runner.runs).toHaveLength(1);
      const charged = await api.database.query<TurnRow>(`select * from turns where client_request_id <> $1 order by started_at desc limit 1`, ['x']);
      expect(charged.rows[0]).toMatchObject({ status: 'failed', charged_microusd: '0' });

      await startRelay();
      await until(async () => {
        const response = await user.send(chat.id, 'back', `retry-${crypto.randomUUID()}`);
        const ok = response.status === 200;
        if (ok) expect(textOf(await readStream(response))).toContain('back');
        else await response.text();
        return ok;
      }, 15_000);
    } finally {
      runner.release();
      await api.close();
      await cutRelay().catch(() => undefined);
    }
  });
});
