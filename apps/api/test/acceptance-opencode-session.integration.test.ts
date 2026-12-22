import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database } from '../src/database/database.js';
import { SandboxLifecycle } from '../src/sandbox/sandbox-lifecycle.js';
import { HarnessAgentRunner } from '../src/turns/harness-agent-runner.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, textOf, until } from './support/backend.js';
import { destroyLeftoverSandboxes, NO_POOL, sandboxes, sh } from './support/sandbox.js';
import { type RecordedRequest, REPLY, ScriptedProvider, STAND_INS } from './support/scripted-provider.js';

/**
 * Whether a follow-up with OpenCode continues OpenCode's own session, and what happens to that
 * session when the API is started again and when the chat gets a new sandbox. The existing
 * tests show this for Claude Code and Codex; for OpenCode they show the same sandbox only.
 *
 * The evidence is the request OpenCode sends to the model: a continued session sends its own
 * history, turn by turn; a new session is handed the conversation as one marked block of text.
 * Real sandboxes and the real OpenCode; the provider is the local script.
 *
 * "Restart" here is a second application in this process on the same database, as in
 * `agent-turn.integration.test.ts`, not a second operating-system process.
 */
const ANTHROPIC_CANARY = `canary-anthropic-${crypto.randomUUID()}`;
const OPENAI_CANARY = `canary-openai-${crypto.randomUUID()}`;
const HANDED_OVER = /<conversation_so_far_[0-9a-f]{16}>/;

interface StoredSession {
  type?: string;
  harnessId?: string;
  data?: { openCodeSessionId?: string };
}

describe.each([
  { name: 'OpenCode with an Anthropic model', modelId: 'claude-haiku-5-5', path: '/v1/messages' },
  { name: 'OpenCode with an OpenAI model', modelId: 'gpt-5.4-mini', path: '/v1/responses' },
])('$name keeps its own session across follow-ups', ({ modelId, path }) => {
  const config = testConfig({ ANTHROPIC_API_KEY: ANTHROPIC_CANARY, OPENAI_API_KEY: OPENAI_CANARY, OPENAI_SPEND_LIMIT_USD: '5', IDLE_SANDBOX_SECONDS: '0' });
  const provider = new ScriptedProvider();
  const newRunner = (): HarnessAgentRunner => new HarnessAgentRunner(sandboxes, config, STAND_INS, NO_POOL);
  let api: TestApi;
  let user: TestUser;
  let chat = '';
  let sandboxId = '';
  let nativeSession = '';

  const state = async (): Promise<{ sandboxId: string; session: StoredSession | null }> => {
    const { rows } = await api.database.query<{ sandboxId: string | null; session: StoredSession | null }>(
      'select sandbox_id as "sandboxId", agent_session as session from chats where id = $1',
      [chat],
    );
    return { sandboxId: rows[0]?.sandboxId ?? '', session: rows[0]?.session ?? null };
  };
  /** One turn, and the model requests it caused. */
  const say = async (text: string): Promise<{ text: string; requests: RecordedRequest[] }> => {
    const before = provider.requests.length;
    const response = await user.send(chat, text);
    if (response.status !== 200) throw new Error(`The turn was refused: ${response.status} ${await response.text()}`);
    const reply = textOf(await readStream(response));
    await until(async () => (await user.json<Array<{ status: string }>>('GET', `/chats/${chat}/turns`)).at(-1)?.status !== 'running', 30_000);
    return { text: reply, requests: provider.requests.slice(before).filter((request) => request.path === path) };
  };
  const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

  beforeAll(async () => {
    const before = new Database(config);
    await destroyLeftoverSandboxes(before);
    await before.close();
    await provider.start();
    await resetTestData(config);
    api = await startApi(config, newRunner());
    user = await TestUser.signIn(api.url);
  });

  afterAll(async () => {
    if (chat !== '') await user.request('DELETE', `/chats/${chat}`);
    await api.close();
    await provider.stop();
  });

  it('sends the first exchange again from its own history on a follow-up, under the same native session id', async () => {
    chat = (await user.createChat('opencode', modelId)).id;
    const first = await say('First question kestrel-7731.');
    expect(first.text).toBe(REPLY);
    expect(first.requests).toHaveLength(1);
    const afterFirst = await state();
    sandboxId = afterFirst.sandboxId;
    nativeSession = afterFirst.session?.data?.openCodeSessionId ?? '';
    expect(afterFirst.session).toMatchObject({ type: 'resume-session', harnessId: 'opencode' });
    expect(nativeSession).not.toBe('');

    const second = await say('Second question osprey-8842.');
    expect(second.text).toBe(REPLY);
    expect(second.requests).toHaveLength(1);
    const body = second.requests[0]?.body ?? '';
    // The agent's own history: the first message and the answer to it as turns of the conversation, not as a pasted transcript.
    expect(body).not.toMatch(HANDED_OVER);
    expect(count(body, 'First question kestrel-7731.')).toBe(1);
    expect(count(body, REPLY)).toBe(1);
    expect(count(body, 'Second question osprey-8842.')).toBe(1);
    expect(second.requests[0]?.messages ?? 0).toBeGreaterThanOrEqual((first.requests[0]?.messages ?? 0) + 2);

    const afterSecond = await state();
    expect(afterSecond.sandboxId).toBe(sandboxId);
    expect(afterSecond.session?.data?.openCodeSessionId).toBe(nativeSession);
  });

  it('continues that same session in the same sandbox after the API was started again', async () => {
    await api.close();
    api = await startApi(config, newRunner());
    const cookie = (user as unknown as { cookie: string }).cookie;
    user = new TestUser(api.url);
    Object.assign(user, { cookie });

    const third = await say('Third question harrier-9953.');
    expect(third.text).toBe(REPLY);
    const body = third.requests.at(-1)?.body ?? '';
    expect(body).not.toMatch(HANDED_OVER);
    expect(count(body, 'First question kestrel-7731.')).toBe(1);
    expect(count(body, 'Second question osprey-8842.')).toBe(1);
    expect(count(body, REPLY)).toBe(2);
    const after = await state();
    expect(after.sandboxId).toBe(sandboxId);
    expect(after.session?.data?.openCodeSessionId).toBe(nativeSession);
  });

  it('starts a new session in a new sandbox after a stop, told the conversation as text, with the files restored', async () => {
    const session = await sandboxes.attach(sandboxId);
    await sh(session, 'echo kept-across-the-stop > /workspace/kept.txt').finally(() => session.close());
    await api.app.get(SandboxLifecycle).stop(chat, 'manual');
    expect(await state()).toEqual({ sandboxId: '', session: null });

    const fourth = await say('Fourth question merlin-1064.');
    expect(fourth.text).toBe(REPLY);
    const after = await state();
    expect(after.sandboxId).not.toBe('');
    expect(after.sandboxId).not.toBe(sandboxId);
    // The native session was not moved: this is another one, and it was given the earlier conversation as one marked block.
    expect(after.session?.data?.openCodeSessionId ?? '').not.toBe('');
    expect(after.session?.data?.openCodeSessionId).not.toBe(nativeSession);
    const body = fourth.requests.at(-1)?.body ?? '';
    expect(body).toMatch(HANDED_OVER);
    for (const said of ['First question kestrel-7731.', 'Second question osprey-8842.', 'Third question harrier-9953.']) expect([said, count(body, said)]).toEqual([said, 1]);
    expect(count(body, 'Fourth question merlin-1064.')).toBe(1);
    const restored = await sandboxes.attach(after.sandboxId);
    expect(await sh(restored, 'cat /workspace/kept.txt').finally(() => restored.close())).toBe('kept-across-the-stop');

    // And from there on it is that new session which continues.
    const fifth = await say('Fifth question hobby-2175.');
    expect(fifth.text).toBe(REPLY);
    expect((await state()).session?.data?.openCodeSessionId).toBe(after.session?.data?.openCodeSessionId);
    expect(count(fifth.requests.at(-1)?.body ?? '', 'Fourth question merlin-1064.')).toBe(1);
  });
});
