import { gunzipSync, gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Sessions } from '../src/auth/principal.js';
import { Database } from '../src/database/database.js';
import { SandboxLifecycle } from '../src/sandbox/sandbox-lifecycle.js';
import { SnapshotStore, SnapshotStoreError } from '../src/sandbox/snapshot-store.js';
import { HarnessAgentRunner } from '../src/turns/harness-agent-runner.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, until } from './support/backend.js';
import { destroyLeftoverSandboxes, NO_POOL, sandboxes, sh } from './support/sandbox.js';
import { run as runCommand, ScriptedProvider, STAND_INS } from './support/scripted-provider.js';

/**
 * Whether an agent goes on with its own conversation after its sandbox was stopped and removed,
 * and what happens when that conversation cannot be used. The evidence is the request the agent
 * sends to the model in the new sandbox: its own history, message by message, or the marked block
 * of text a new session is given. Real sandboxes, real agents and the real object store; the
 * model provider is the local script.
 */
const ANTHROPIC_CANARY = `canary-anthropic-${crypto.randomUUID()}`;
const OPENAI_CANARY = `canary-openai-${crypto.randomUUID()}`;
const ADMIN_EMAIL = 'session-admin@example.test';
const ADMIN_PASSWORD = 'a synthetic test password';
const HANDED_OVER = /<conversation_so_far_[0-9a-f]{16}>/;
const FIRST = 'First question kestrel-7731.';
const SECOND = 'Second question osprey-8842.';
const THIRD = 'Third question harrier-9953.';

interface StoredState {
  data?: Record<string, unknown> & { bridge?: { privateKey?: string }; sandboxCredentialEnvironment?: Record<string, string> };
}
interface SavedSession {
  key: string;
  nativeId: string;
}
interface Turn {
  status: string;
}

const AGENTS = [
  { agent: 'claude-code', model: 'claude-haiku-5-5', idField: 'claudeSessionId', file: /^\.claude\/projects\/-workspace\/[0-9a-f-]{36}\.jsonl$/, conversation: '.claude/projects/-workspace/*.jsonl' },
  { agent: 'codex', model: 'gpt-5.4-mini', idField: 'threadId', file: /^\.codex\/sessions\/\d{4}\/\d\d\/\d\d\/rollout-[^/]+\.jsonl$/, conversation: '.codex/sessions/*/*/*/rollout-*.jsonl' },
  { agent: 'opencode', model: 'claude-haiku-5-5', idField: 'openCodeSessionId', file: /^\.local\/share\/opencode\/session-export\.json$/, conversation: '.local/share/opencode/opencode.db*' },
] as const;

describe('an agent goes on with its own conversation after an idle stop', () => {
  const config = testConfig({ ANTHROPIC_API_KEY: ANTHROPIC_CANARY, OPENAI_API_KEY: OPENAI_CANARY, OPENAI_SPEND_LIMIT_USD: '50', IDLE_SANDBOX_SECONDS: '600' });
  const provider = new ScriptedProvider();
  const chats: string[] = [];
  let api: TestApi;
  let admin: TestUser;
  let user: TestUser;
  let lifecycle: SandboxLifecycle;
  let store: SnapshotStore;

  const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;
  const createChat = async (agent: string, model: string): Promise<string> => {
    const { id } = await user.createChat(agent, model);
    chats.push(id);
    return id;
  };
  const state = async (chat: string): Promise<{ sandboxId: string | null; session: StoredState | null }> =>
    (await api.database.query<{ sandboxId: string | null; session: StoredState | null }>('select sandbox_id as "sandboxId", agent_session as session from chats where id = $1', [chat])).rows[0] ?? {
      sandboxId: null,
      session: null,
    };
  const savedSessions = async (chat: string): Promise<SavedSession[]> =>
    (await api.database.query<SavedSession>(
      `select sessions.object_key as key, sessions.native_id as "nativeId"
       from agent_session_snapshots sessions join workspace_snapshots saved on saved.id = sessions.snapshot_id where saved.chat_id = $1 order by saved.version`,
      [chat],
    )).rows;
  /** One turn, and the last model request it caused. */
  const say = async (chat: string, text: string): Promise<{ turn: Turn | undefined; body: string; messages: number }> => {
    const before = provider.modelRequests().length;
    const response = await user.send(chat, text);
    if (response.status !== 200) throw new Error(`The turn was refused: ${response.status} ${await response.text()}`);
    await readStream(response);
    const last = async (): Promise<Turn | undefined> => (await user.json<Turn[]>('GET', `/chats/${chat}/turns`)).at(-1);
    await until(async () => (await last())?.status !== 'running', 30_000);
    const requests = provider.modelRequests().slice(before);
    return { turn: await last(), body: requests.at(-1)?.body ?? '', messages: requests.at(-1)?.messages ?? 0 };
  };
  const inSandbox = async (chat: string, command: string): Promise<string> => {
    const session = await sandboxes.attach((await state(chat)).sandboxId ?? '');
    return sh(session, command).finally(() => session.close());
  };
  /** The idle stop as the sweep does it, for a chat that has been idle for a day. */
  const idleStop = async (chat: string): Promise<void> => {
    const { sandboxId } = await state(chat);
    await api.database.query(`update chats set sandbox_used_at = now() - interval '1 day' where id = $1`, [chat]);
    await lifecycle.sweep();
    expect(await state(chat)).toEqual({ sandboxId: null, session: null });
    expect(await sandboxes.inspect(sandboxId ?? '')).toBeUndefined();
  };
  /** The new session was given what was said as text, once, and the new message once. */
  const expectHandedOver = (sent: { turn: Turn | undefined; body: string }, message: string): void => {
    expect(sent.turn?.status).toBe('completed');
    expect(sent.body).toMatch(HANDED_OVER);
    expect([count(sent.body, FIRST), count(sent.body, message)]).toEqual([1, 1]);
  };

  beforeAll(async () => {
    const before = new Database(config);
    await destroyLeftoverSandboxes(before);
    await before.close();
    await provider.start();
    await resetTestData(config);
    api = await startApi(config, new HarnessAgentRunner(sandboxes, config, STAND_INS, NO_POOL));
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const signedIn = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
    if (signedIn === undefined) throw new Error('The administrator could not sign in.');
    admin = signedIn;
    user = await TestUser.signIn(api.url);
    lifecycle = api.app.get(SandboxLifecycle);
    store = api.app.get(SnapshotStore);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    for (const chat of chats) await user.request('DELETE', `/chats/${chat}`);
    await api.close();
    await provider.stop();
  });

  describe.each(AGENTS)('$agent', ({ agent, model, idField, file, conversation }) => {
    it('continues its own session in a new sandbox, with the files and without the transcript', async () => {
      const chat = await createChat(agent, model);
      const first = await say(chat, `${FIRST} ${runCommand('echo written-by-the-agent > /workspace/kept.txt')}`);
      expect(first.turn?.status).toBe('completed');
      const before = await state(chat);
      const nativeId = before.session?.data?.[idField];
      expect(nativeId).toEqual(expect.any(String));

      await idleStop(chat);
      const [saved] = await savedSessions(chat);
      expect(saved?.nativeId).toBe(nativeId);
      const tar = gunzipSync((await store.get(saved?.key ?? '')) ?? new Uint8Array()).toString('latin1');
      expect(tar).toContain(FIRST);
      // The conversation and nothing else: no provider key, no stand-in for one, nothing of the bridge.
      const secrets = [ANTHROPIC_CANARY, OPENAI_CANARY, before.session?.data?.bridge?.privateKey ?? '', ...Object.values(before.session?.data?.sandboxCredentialEnvironment ?? {})];
      expect(secrets.length).toBeGreaterThanOrEqual(4);
      for (const secret of secrets) expect([secret.length > 20, tar.includes(secret)]).toEqual([true, false]);
      const names = [...tar.matchAll(/(?:^|\0)(\.[\w./:-]{5,99})\0+0000\d{3}\0/g)].map((match) => match[1] ?? '');
      expect(names).toHaveLength(1);
      expect(names[0]).toMatch(file);
      expect(JSON.stringify((await api.database.query('select * from agent_session_snapshots where object_key = $1', [saved?.key])).rows)).not.toMatch(/privateKey|aisdkhc_|"port"/);

      const second = await say(chat, SECOND);
      expect(second.turn?.status).toBe('completed');
      expect((await state(chat)).sandboxId).not.toBe(before.sandboxId);
      expect(await inSandbox(chat, 'cat /workspace/kept.txt')).toBe('written-by-the-agent');
      // Its own history: the earlier message as a message, the new one once, and no pasted conversation.
      expect(second.body).not.toMatch(HANDED_OVER);
      expect([count(second.body, FIRST), count(second.body, SECOND)]).toEqual([1, 1]);
      expect(second.messages).toBeGreaterThan(first.messages);
      expect((await state(chat)).session?.data?.[idField]).toBe(nativeId);

      // And it goes on from there in the same sandbox, and through a second stop.
      const third = await say(chat, THIRD);
      expect([count(third.body, FIRST), count(third.body, SECOND), count(third.body, THIRD)]).toEqual([1, 1, 1]);
      await idleStop(chat);
      const fourth = await say(chat, 'Fourth question merlin-1064.');
      expect(fourth.body).not.toMatch(HANDED_OVER);
      expect([FIRST, SECOND, THIRD].map((said) => count(fourth.body, said))).toEqual([1, 1, 1]);
    });

    it('starts a new session with the transcript when the saved conversation is damaged', async () => {
      const chat = await createChat(agent, model);
      await say(chat, FIRST);
      await inSandbox(chat, 'echo kept > /workspace/kept.txt');
      await idleStop(chat);
      const [saved] = await savedSessions(chat);
      await store.put(saved?.key ?? '', gzipSync(Buffer.from('not what was saved')));
      expectHandedOver(await say(chat, SECOND), SECOND);
      expect(await inSandbox(chat, 'cat /workspace/kept.txt')).toBe('kept');
      const messages = (await user.json<{ messages: Array<{ role: string }> }>('GET', `/chats/${chat}`)).messages;
      expect(messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    });

    it('starts a new session with the transcript when the agent cannot continue what was saved', async () => {
      const chat = await createChat(agent, model);
      await say(chat, FIRST);
      // Damaged before it was saved, so the archive is what was stored and matches its hash.
      const nativeId = String((await state(chat)).session?.data?.[idField]);
      await inSandbox(chat, agent === 'opencode' ? `python3 -c 'import sqlite3; c = sqlite3.connect("/home/node/.local/share/opencode/opencode.db"); c.execute("delete from message where session_id = ?", ("${nativeId}",)); c.commit()'` : `for f in ~/${conversation}; do echo '{}' > $f; done`);
      await idleStop(chat);
      expect(await savedSessions(chat)).toHaveLength(1);
      expectHandedOver(await say(chat, SECOND), SECOND);
      // The chat is not left with a session that fails again.
      const third = await say(chat, THIRD);
      expect([third.turn?.status, count(third.body, SECOND), count(third.body, THIRD)]).toEqual(['completed', 1, 1]);
    });
  });

  it('keeps the workspace save, and goes on with the transcript, when the session cannot be stored', async () => {
    const chat = await createChat('claude-code', 'claude-haiku-5-5');
    await say(chat, FIRST);
    await inSandbox(chat, 'echo kept > /workspace/kept.txt');
    const put = store.put.bind(store);
    vi.spyOn(store, 'put').mockImplementation((key, body) => (key.endsWith('.session.tgz') ? Promise.reject(new SnapshotStoreError(503)) : put(key, body)));
    await idleStop(chat);
    expect(await savedSessions(chat)).toEqual([]);
    expect(await lifecycle.status(chat)).toMatchObject({ state: 'stopped', error: null });
    expectHandedOver(await say(chat, SECOND), SECOND);
    expect(await inSandbox(chat, 'cat /workspace/kept.txt')).toBe('kept');
  });

  it('does not continue a session that is older than the conversation, or that belongs to another model', async () => {
    const chat = await createChat('claude-code', 'claude-haiku-5-5');
    await say(chat, FIRST);
    await lifecycle.save(chat, 'manual');
    await say(chat, SECOND);
    // Removed without saving: the saved session does not know the second exchange.
    await lifecycle.remove(chat);
    expect(await savedSessions(chat)).toHaveLength(1);
    const third = await say(chat, THIRD);
    expectHandedOver(third, THIRD);
    expect(count(third.body, SECOND)).toBe(1);

    await idleStop(chat);
    expect((await user.request('PATCH', `/chats/${chat}`, { agentId: 'claude-code', modelId: 'claude-sonnet-5-5' })).status).toBe(200);
    expectHandedOver(await say(chat, 'Fourth question merlin-1064.'), 'Fourth question merlin-1064.');
  });

  it('gives Codex the transcript when the turn has skills, because its adapter then starts an empty thread', async () => {
    const chat = await createChat('codex', 'gpt-5.4-mini');
    await say(chat, FIRST);
    await idleStop(chat);
    expect(await savedSessions(chat)).toHaveLength(1);
    await admin.json('POST', '/admin/skills/import', { skillMd: '---\nname: session-skill\ndescription: A synthetic skill.\n---\nSay hello.\n', files: [], note: 'first' });
    await admin.json('PUT', '/admin/skills/session-skill/active', { version: 1 });
    await admin.json('PUT', '/admin/skills/session-skill', { agents: ['codex'], alwaysOn: true, enabled: true });
    try {
      expectHandedOver(await say(chat, SECOND), SECOND);
    } finally {
      await admin.json('PUT', '/admin/skills/session-skill', { enabled: false });
    }
  });

  it('gives Codex the transcript when the skills of a live session change, once, and not while they stay the same', async () => {
    const chat = await createChat('codex', 'gpt-5.4-mini');
    await say(chat, FIRST);
    expect((await say(chat, SECOND)).body).not.toMatch(HANDED_OVER);
    await admin.json('POST', '/admin/skills/import', { skillMd: '---\nname: live-skill\ndescription: A synthetic skill.\n---\nSay hello.\n', files: [], note: 'first' });
    await admin.json('PUT', '/admin/skills/live-skill/active', { version: 1 });
    await admin.json('PUT', '/admin/skills/live-skill', { agents: ['codex'], alwaysOn: true, enabled: true });
    try {
      const third = await say(chat, THIRD);
      expectHandedOver(third, THIRD);
      expect(count(third.body, SECOND)).toBe(1);
      // The new thread knows it from here on: nothing is sent twice.
      const fourth = await say(chat, 'Fourth question merlin-1064.');
      expect([count(fourth.body, FIRST), count(fourth.body, THIRD)]).toEqual([1, 1]);
    } finally {
      await admin.json('PUT', '/admin/skills/live-skill', { enabled: false });
    }
  });

  it('does not store a conversation that holds an answer the user was promised is not kept', async () => {
    const chat = await createChat('claude-code', 'claude-haiku-5-5');
    await say(chat, FIRST);
    await api.database.query(`update messages set parts = parts || $2::jsonb where chat_id = $1 and role = 'assistant'`, [
      chat,
      JSON.stringify([{ type: 'tool-askUserQuestions', toolCallId: 'q', state: 'output-available', input: {}, output: { answers: { q1: { freeform: '(hidden)' } } } }]),
    ]);
    await idleStop(chat);
    expect(await savedSessions(chat)).toEqual([]);
  });

  it('removes the stored sessions with the workspace copies they belong to, and finds the ones never recorded', async () => {
    const chat = await createChat('claude-code', 'claude-haiku-5-5');
    await say(chat, FIRST);
    // Two copies are kept: the first goes when the third is made.
    for (let version = 1; version <= 3; version += 1) await lifecycle.save(chat, 'manual');
    const kept = await savedSessions(chat);
    expect(kept).toHaveLength(2);
    expect(kept.every(({ key }) => /\/[23]-/.test(key))).toBe(true);
    const orphan = `chats/${crypto.randomUUID()}/1-${'a'.repeat(64)}.session.tgz`;
    await store.put(orphan, Buffer.from('never recorded'));
    await lifecycle.reconcile(-60_000);
    expect(await store.get(orphan)).toBeUndefined();
    for (const { key } of kept) expect(await store.get(key)).toBeDefined();

    await lifecycle.discardSaved(chat);
    await lifecycle.sweep();
    for (const { key } of kept) expect(await store.get(key)).toBeUndefined();

    const saved = await lifecycle.save(chat, 'manual');
    expect(saved.version).toBe(1);
    const [last] = await savedSessions(chat);
    expect(await store.get(last?.key ?? '')).toBeDefined();
    expect((await user.request('DELETE', `/chats/${chat}`)).status).toBeLessThan(300);
    await lifecycle.sweep();
    expect(await store.get(last?.key ?? '')).toBeUndefined();
  });
});
