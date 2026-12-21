import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Sessions } from '../src/auth/principal.js';
import { SandboxLifecycle } from '../src/sandbox/sandbox-lifecycle.js';
import { SnapshotStore } from '../src/sandbox/snapshot-store.js';
import { exportWorkspace, importWorkspace, inspectArchive, workspaceFingerprint } from '../src/sandbox/workspace-archive.js';
import { HarnessAgentRunner } from '../src/turns/harness-agent-runner.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, textOf, until } from './support/backend.js';
import { NO_POOL, sandboxes, sh } from './support/sandbox.js';
import { REPLY, run as runCommand, RUN_DONE, ScriptedProvider, STAND_INS } from './support/scripted-provider.js';

/**
 * What a chat keeps when its sandbox changes: on a fallback to another provider, on a change of
 * agent, and after an idle stop. Real sandboxes, the real agent CLIs and the real object store;
 * only the model provider is a local script, so nothing here calls Anthropic or OpenAI.
 */
const ANTHROPIC_CANARY = `canary-anthropic-${crypto.randomUUID()}`;
const OPENAI_CANARY = `canary-openai-${crypto.randomUUID()}`;
const ADMIN_EMAIL = 'continuity-admin@example.test';
const ADMIN_PASSWORD = 'a synthetic test password';
const SONNET = 'claude-sonnet-5-5';
const HAIKU = 'claude-haiku-5-5';
const MINI = 'gpt-5.4-mini';

interface Usage {
  id: string;
  status: string;
  errorCode: string | null;
  agentId: string;
  modelId: string;
  requestedAgentId: string | null;
  requestedModelId: string | null;
  runtime: {
    skills: Array<{ name: string }>;
    skillsUsed: string[];
    attempts: Array<{ agentId: string; modelId: string; result: string; reason: string | null; providerStatus?: number }>;
  } | null;
}
interface View {
  status: string;
  lifecycle: { state: string; savedAt: string | null; error: string | null };
}

describe('a chat keeps its files and its conversation when its sandbox changes', () => {
  const config = testConfig({ ANTHROPIC_API_KEY: ANTHROPIC_CANARY, OPENAI_API_KEY: OPENAI_CANARY, OPENAI_SPEND_LIMIT_USD: '5' });
  const provider = new ScriptedProvider();
  let api: TestApi;
  let admin: TestUser;
  let user: TestUser;
  let lifecycle: SandboxLifecycle;
  let store: SnapshotStore;
  let defaultRoute: Record<string, unknown>;
  const chatIds: string[] = [];
  const loose: string[] = [];

  const createChat = async (agentId: string, modelId: string): Promise<string> => {
    const { id } = await user.createChat(agentId, modelId);
    chatIds.push(id);
    return id;
  };
  const sandboxOf = async (chatId: string): Promise<string | null> =>
    (await api.database.query<{ sandbox_id: string | null }>('select sandbox_id from chats where id = $1', [chatId])).rows[0]?.sandbox_id ?? null;
  const inSandbox = async (chatId: string, command: string): Promise<string> => {
    const sandboxId = await sandboxOf(chatId);
    if (sandboxId === null) throw new Error('The chat has no sandbox.');
    const session = await sandboxes.attach(sandboxId);
    try {
      return await sh(session, command);
    } finally {
      await session.close();
    }
  };
  const lastUsage = async (chatId: string): Promise<Usage> => {
    const last = (await user.json<Usage[]>('GET', `/chats/${chatId}/turns`)).at(-1);
    if (last === undefined) throw new Error('The chat has no turn.');
    return last;
  };
  /** Runs one turn and returns its text, its record and the model requests it caused. */
  const run = async (chatId: string, text: string): Promise<{ text: string; turn: Usage; requests: ScriptedProvider['requests'] }> => {
    const before = provider.modelRequests().length;
    const response = await user.send(chatId, text);
    if (response.status !== 200) throw new Error(`The turn was refused: ${response.status} ${await response.text()}`);
    const chunks = await readStream(response);
    await until(async () => (await lastUsage(chatId)).status !== 'running', 30_000);
    return { text: textOf(chunks), turn: await lastUsage(chatId), requests: provider.modelRequests().slice(before) };
  };
  const setRoute = (changes: Record<string, unknown>): Promise<unknown> => admin.json('PUT', '/admin/routing/routes/chat', { ...defaultRoute, ...changes });
  const view = (chatId: string): Promise<View> => user.json<View>('GET', `/chats/${chatId}/sandbox`);
  const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;
  const snapshots = async (chatId: string): Promise<Array<{ version: number; key: string; sha256: string; bytes: number }>> =>
    (await api.database.query<{ version: number; key: string; sha256: string; bytes: number }>(
      'select version, object_key as key, sha256, bytes::int as bytes from workspace_snapshots where chat_id = $1 order by version',
      [chatId],
    )).rows;

  beforeAll(async () => {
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
    defaultRoute = (await admin.json<{ routes: { chat: Record<string, unknown> } }>('GET', '/admin/routing')).routes.chat;
    await admin.json('PUT', '/admin/routing/breaker', { failureThreshold: 10, cooldownSeconds: 60 });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    provider.down.clear();
  });

  afterAll(async () => {
    for (const chatId of chatIds) await user.request('DELETE', `/chats/${chatId}`);
    for (const sandboxId of loose) await sandboxes.destroy(sandboxId).catch(() => undefined);
    await api.close();
    await provider.stop();
  });

  it('moves a workspace from one sandbox to another as it is, packed and unpacked by the sandbox user', async () => {
    const limits = config.sandbox.archive;
    const from = await sandboxes.create({ allowedHosts: [] });
    loose.push(from.id);
    const to = await sandboxes.create({ allowedHosts: [] });
    loose.push(to.id);
    await sh(
      from,
      [
        'cd /workspace',
        'mkdir -p src/deep/er empty "with space"',
        'printf "export {};\\n" > src/index.ts',
        'head -c 70000 /dev/urandom > src/deep/er/blob.bin',
        'printf "#!/bin/sh\\necho hi\\n" > run.sh && chmod 755 run.sh',
        'printf "quoted" > "with space/it\'s.txt"',
        'ln -s src/index.ts latest',
        'ln -s /usr/bin/python3 interpreter',
        'ln src/index.ts hard.ts',
      ].join(' && '),
    );
    const listing = `cd /workspace && find . -mindepth 1 -printf '%y %m %s %l %p\\n' | LC_ALL=C sort && find . -type f -exec sha256sum {} + | LC_ALL=C sort -k2`;
    const before = await sh(from, listing);
    const fingerprint = await workspaceFingerprint(from);

    const { archive, summary } = await exportWorkspace(from, limits);
    expect(summary).toEqual(inspectArchive(archive, limits));
    expect(summary.entries).toBe(Number(await sh(from, 'find /workspace -mindepth 1 | wc -l')));
    // Packing changes nothing in the workspace it reads, and leaves no temporary file behind.
    expect(await workspaceFingerprint(from)).toBe(fingerprint);
    expect(await sh(from, 'ls /tmp | grep -c incorta-export || true')).toBe('0');

    expect(await importWorkspace(to, archive, summary, limits)).toEqual(summary);
    expect(await sh(to, listing)).toBe(before);
    expect(await sh(to, 'stat -c %U:%G /workspace/src/index.ts /workspace/src /workspace/run.sh | sort -u')).toBe('node:node');
    expect(await sh(to, 'sh /workspace/run.sh')).toBe('hi');
    expect(await sh(to, 'ls /tmp | grep -c incorta-import || true')).toBe('0');

    // An archive that is not the one that was expected is not unpacked at all.
    const third = await sandboxes.create({ allowedHosts: [] });
    loose.push(third.id);
    const altered = Uint8Array.from(archive);
    altered[altered.length - 20] = (altered[altered.length - 20] ?? 0) ^ 0xff;
    await expect(importWorkspace(third, altered, summary, limits)).rejects.toMatchObject({ problem: expect.stringMatching(/integrity_mismatch|archive_unreadable/) as string });
    expect(await sh(third, 'find /workspace -mindepth 1 | wc -l')).toBe('0');
    // A workspace past the limit is refused before anything is packed.
    await expect(exportWorkspace(from, { ...limits, maxUnpackedBytes: 10_000 })).rejects.toMatchObject({ problem: 'workspace_too_large' });
    // The fingerprint notices a change of content that keeps the size.
    await sh(from, 'sleep 0.05; printf "export []\\n" > /workspace/src/index.ts');
    expect(await workspaceFingerprint(from)).not.toBe(fingerprint);
    await Promise.all([from.close(), to.close(), third.close()]);
  });

  it('falls back from Claude Code on Anthropic to Codex on OpenAI in a new sandbox, with the files and the message once', async () => {
        await setRoute({ fallbacks: [{ agentId: 'codex', modelId: MINI }] });
    const chat = await createChat('claude-code', SONNET);
    expect((await run(chat, 'First question alpha-7.')).text).toBe(REPLY);
    const first = await sandboxOf(chat);
    await inSandbox(chat, 'mkdir -p /workspace/site && echo kept-by-the-chat > /workspace/site/kept.txt');

    provider.down.add(SONNET);
    const { text, turn, requests } = await run(chat, 'Second question beta-9.');
    provider.down.delete(SONNET);
    expect(text).toBe(REPLY);
    expect([turn.status, turn.agentId, turn.modelId, turn.requestedAgentId, turn.requestedModelId]).toEqual(['completed', 'codex', MINI, 'claude-code', SONNET]);
    expect(turn.runtime?.attempts).toEqual([
      { agentId: 'claude-code', modelId: SONNET, result: 'failed', reason: 'provider_unavailable', providerStatus: 503 },
      { agentId: 'codex', modelId: MINI, result: 'used', reason: null },
    ]);

    // A different sandbox, made for the other provider; the one it left is gone.
    const second = await sandboxOf(chat);
    expect(second).not.toBe(first);
    expect(await sandboxes.inspect(first ?? '')).toBeUndefined();
    expect(await inSandbox(chat, 'cat /workspace/site/kept.txt')).toBe('kept-by-the-chat');

    // Each provider saw its own credential only, put there by the broker.
    const openai = requests.filter((request) => request.path.endsWith('/responses'));
    const anthropic = requests.filter((request) => request.path.endsWith('/messages'));
    expect(openai.length).toBeGreaterThan(0);
    expect(new Set(openai.map((request) => request.credential))).toEqual(new Set([`Bearer ${OPENAI_CANARY}`]));
    expect(new Set(anthropic.map((request) => request.credential))).toEqual(new Set([ANTHROPIC_CANARY]));
    expect(await inSandbox(chat, `grep -rl -e '${OPENAI_CANARY}' -e '${ANTHROPIC_CANARY}' /workspace /home/node /tmp 2>/dev/null | wc -l`)).toBe('0');
    // Codex was given the conversation so far, and the message of this turn once.
    const body = openai.at(-1)?.body ?? '';
    expect(count(body, 'First question alpha-7.')).toBeGreaterThanOrEqual(1);
    expect(count(body, 'Second question beta-9.')).toBe(1);
    // One user message was stored for the turn.
    const stored = await user.json<{ chat: { agentId: string; modelId: string }; messages: Array<{ role: string; parts: Array<{ text?: string }> }> }>('GET', `/chats/${chat}`);
    expect(stored.messages.filter((message) => message.role === 'user' && message.parts.some((part) => part.text === 'Second question beta-9.'))).toHaveLength(1);
    expect(stored.chat).toMatchObject({ agentId: 'claude-code', modelId: SONNET });

    // The next turn is back on what the user chose, in a sandbox for that provider, files and all.
    const back = await run(chat, 'Third question gamma-3.');
    expect([back.text, back.turn.agentId, back.turn.modelId, back.turn.requestedModelId]).toEqual([REPLY, 'claude-code', SONNET, null]);
    expect(await sandboxOf(chat)).not.toBe(second);
    expect(await inSandbox(chat, 'cat /workspace/site/kept.txt')).toBe('kept-by-the-chat');
    const returned = back.requests.findLast((request) => request.path.endsWith('/messages'))?.body ?? '';
    expect(count(returned, 'Second question beta-9.')).toBeGreaterThanOrEqual(1);
    expect(count(returned, 'Third question gamma-3.')).toBe(1);
    await setRoute({});
  });

  it('does not fall back after the agent changed a file, and keeps what it did', async () => {
    await setRoute({ fallbacks: [{ agentId: 'claude-code', modelId: HAIKU }] });
    const chat = await createChat('claude-code', SONNET);
    // The model asks for a command, the agent runs it, and the next request to the model fails.
    const response = await user.send(chat, `Do this. ${runCommand('echo changed > /workspace/changed.txt')}`);
    const watching = (async () => {
      await until(async () => (await sandboxOf(chat)) !== null && (await inSandbox(chat, 'cat /workspace/changed.txt 2>/dev/null || true')) === 'changed', 60_000);
      provider.down.add(SONNET);
    })();
    const chunks = await readStream(response);
    await watching.catch(() => undefined);
    await until(async () => (await lastUsage(chat)).status !== 'running', 30_000);
    const turn = await lastUsage(chat);
    const usedHaiku = turn.runtime?.attempts.some((attempt) => attempt.modelId === HAIKU) ?? false;
    // Whether the outage landed before the turn ended or not, nothing was run a second time.
    expect(usedHaiku).toBe(false);
    expect(await inSandbox(chat, 'cat /workspace/changed.txt')).toBe('changed');
    if (turn.status === 'completed') expect(textOf(chunks)).toContain(RUN_DONE);
    else expect(turn.runtime?.attempts.at(-1)).toMatchObject({ modelId: SONNET, result: 'failed' });
    await setRoute({});
  });

  it('lets the user change agent and model in a chat, and the next turn has the files and the conversation', async () => {
    const chat = await createChat('claude-code', SONNET);
    await run(chat, 'First question delta-4.');
    const first = await sandboxOf(chat);
    await inSandbox(chat, 'echo page > /workspace/index.html');

    const changed = await user.request('PATCH', `/chats/${chat}`, { agentId: 'opencode', modelId: HAIKU });
    expect(changed.status).toBe(200);
    const { text, turn, requests } = await run(chat, 'Second question epsilon-5.');
    expect([text, turn.status, turn.agentId, turn.modelId, turn.requestedAgentId, turn.requestedModelId]).toEqual([REPLY, 'completed', 'opencode', HAIKU, null, null]);
    expect(await sandboxOf(chat)).not.toBe(first);
    expect(await sandboxes.inspect(first ?? '')).toBeUndefined();
    expect(await inSandbox(chat, 'cat /workspace/index.html')).toBe('page');
    const body = requests.findLast((request) => request.model === HAIKU)?.body ?? '';
    expect(count(body, 'First question delta-4.')).toBeGreaterThanOrEqual(1);
    expect(count(body, 'Second question epsilon-5.')).toBe(1);

    // A follow-up on the same pair continues the same sandbox and the same agent session.
    const sandboxId = await sandboxOf(chat);
    const next = await run(chat, 'Third question zeta-6.');
    expect([next.text, await sandboxOf(chat)]).toEqual([REPLY, sandboxId]);

    // To Codex and OpenAI: another provider, so another sandbox again.
    expect((await user.request('PATCH', `/chats/${chat}`, { agentId: 'codex', modelId: MINI })).status).toBe(200);
    const codex = await run(chat, 'Fourth question eta-7.');
    expect([codex.text, codex.turn.agentId, codex.turn.modelId]).toEqual([REPLY, 'codex', MINI]);
    expect(await inSandbox(chat, 'cat /workspace/index.html')).toBe('page');
    expect(count(codex.requests.at(-1)?.body ?? '', 'Third question zeta-6.')).toBeGreaterThanOrEqual(1);
  });

  describe('an idle sandbox', () => {
    let chat: string;

    it('is saved to object storage, checked, and only then removed', async () => {
      expect(lifecycle.snapshotsAvailable).toBe(true);
      chat = await createChat('claude-code', SONNET);
      await run(chat, 'First question theta-8.');
      const sandboxId = await sandboxOf(chat);
      await inSandbox(chat, `mkdir -p /workspace/app && echo saved-file > /workspace/app/data.txt && ln -s app/data.txt /workspace/link`);
      expect(await view(chat)).toMatchObject({ status: 'ready', lifecycle: { state: 'running', savedAt: null } });

      // Not idle yet: a pass over the sandboxes leaves it alone.
      await lifecycle.sweep();
      expect(await sandboxOf(chat)).toBe(sandboxId);
      await api.database.query(`update chats set sandbox_used_at = now() - interval '1 day', updated_at = now() - interval '1 day' where id = $1`, [chat]);
      await lifecycle.sweep();

      expect(await sandboxOf(chat)).toBeNull();
      expect(await sandboxes.inspect(sandboxId ?? '')).toBeUndefined();
      const saved = await snapshots(chat);
      expect(saved).toHaveLength(1);
      const object = await store.get(saved[0]?.key ?? '');
      expect(object?.byteLength).toBe(saved[0]?.bytes);
      expect(createHash('sha256').update(object ?? new Uint8Array()).digest('hex')).toBe(saved[0]?.sha256);
      // The saved copy holds the workspace and nothing of the credentials or the agent's own state.
      const plain = Buffer.from(object ?? new Uint8Array()).toString('latin1');
      const unpacked = (await import('node:zlib')).gunzipSync(object ?? new Uint8Array()).toString('latin1');
      for (const secret of [ANTHROPIC_CANARY, OPENAI_CANARY, '.claude/', 'First question theta-8.']) {
        expect([secret, plain.includes(secret), unpacked.includes(secret)]).toEqual([secret, false, false]);
      }
      expect(unpacked).toContain('saved-file');
      const seen = await view(chat);
      expect(seen).toMatchObject({ status: 'none', lifecycle: { state: 'stopped', error: null } });
      expect(seen.lifecycle.savedAt).not.toBeNull();
    });

    it('comes back with its files in a new sandbox when the chat goes on', async () => {
      const { text, turn, requests } = await run(chat, 'Second question iota-9.');
      expect([text, turn.status]).toEqual([REPLY, 'completed']);
      expect(await inSandbox(chat, 'cat /workspace/app/data.txt; readlink /workspace/link')).toBe('saved-file\napp/data.txt');
      expect(await view(chat)).toMatchObject({ status: 'ready', lifecycle: { state: 'running' } });
      // The agent's own session was not saved: a new one is told what was said.
      const body = requests.at(-1)?.body ?? '';
      expect(count(body, 'First question theta-8.')).toBeGreaterThanOrEqual(1);
      expect(count(body, 'Second question iota-9.')).toBe(1);
    });

    it('keeps the sandbox when the stored copy does not read back as it was sent', async () => {
      const sandboxId = await sandboxOf(chat);
      vi.spyOn(store, 'get').mockResolvedValueOnce(new Uint8Array([1, 2, 3]));
      await expect(lifecycle.stop(chat, 'manual')).rejects.toMatchObject({ response: { code: 'snapshot_failed' } });
      expect(await sandboxOf(chat)).toBe(sandboxId);
      expect((await sandboxes.inspect(sandboxId ?? ''))?.state).toBe('Running');
      expect(await view(chat)).toMatchObject({ status: 'ready', lifecycle: { state: 'running', error: 'integrity_mismatch' } });
      // The copy saved earlier is still the one on record.
      expect((await snapshots(chat)).map((row) => row.version)).toEqual([1]);

      // An upload that fails half way leaves it there too.
      vi.spyOn(store, 'put').mockRejectedValueOnce(new Error('connection reset'));
      await expect(lifecycle.stop(chat, 'manual')).rejects.toMatchObject({ response: { code: 'snapshot_failed' } });
      expect(await sandboxOf(chat)).toBe(sandboxId);
      expect((await run(chat, 'Still here?')).text).toBe(REPLY);
    });

    it('refuses a turn while the workspace is being saved, and a save while a turn runs', async () => {
      await api.database.query(`update chats set sandbox_state = 'saving' where id = $1`, [chat]);
      const refused = await user.send(chat, 'hello');
      expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([409, 'workspace_busy']);
      await api.database.query(`update chats set sandbox_state = 'running' where id = $1`, [chat]);

      // Both at once: exactly one of them goes ahead, and nothing is lost either way.
      await inSandbox(chat, 'echo second-version > /workspace/app/data.txt');
      const [stopping, sending] = await Promise.allSettled([lifecycle.stop(chat, 'manual'), user.send(chat, 'Racing question.')]);
      const sent = sending.status === 'fulfilled' ? sending.value : undefined;
      if (sent?.status === 200) await readStream(sent);
      await until(async () => (await lastUsage(chat)).status !== 'running', 30_000);
      expect([stopping.status === 'fulfilled', sent?.status === 200]).not.toEqual([false, false]);
      if (stopping.status === 'fulfilled' && sent?.status === 200) {
        // The save finished first and the turn restored what it saved.
        expect((await lastUsage(chat)).status).toBe('completed');
      }
      if ((await sandboxOf(chat)) === null) await run(chat, 'Wake up.');
      expect(await inSandbox(chat, 'cat /workspace/app/data.txt')).toBe('second-version');
    });

    it('falls back to the copy before when the newest one is damaged, and fails safely when none can be used', async () => {
      await inSandbox(chat, 'echo third-version > /workspace/app/data.txt');
      await lifecycle.stop(chat, 'manual');
      const saved = await snapshots(chat);
      expect(saved.length).toBe(2);
      const newest = saved.at(-1);
      const older = saved.at(0);
      // The newest object is overwritten behind the application's back.
      await store.put(newest?.key ?? '', new TextEncoder().encode('not the archive that was saved'));
      const restored = await run(chat, 'Restore question kappa-1.');
      expect(restored.turn.status).toBe('completed');
      expect(await inSandbox(chat, 'cat /workspace/app/data.txt')).not.toBe('third-version');

      // Now every copy is unusable: the turn fails with a name for it, nothing half-restored is left behind.
      await lifecycle.stop(chat, 'manual');
      for (const row of await snapshots(chat)) await store.put(row.key, new Uint8Array([0x1f, 0x8b, 0, 0]));
      const failed = await run(chat, 'Restore question lambda-2.');
      expect([failed.turn.status, failed.turn.errorCode, failed.text]).toEqual(['failed', 'workspace_unavailable', '']);
      expect(await sandboxOf(chat)).toBeNull();
      expect(await view(chat)).toMatchObject({ status: 'none', lifecycle: { state: 'stopped', error: 'archive_unreadable' } });
      // Trying again changes nothing; only the owner's explicit choice starts the chat empty.
      expect((await run(chat, 'Again?')).turn.errorCode).toBe('workspace_unavailable');
      const other = await TestUser.signIn(api.url);
      expect((await other.request('DELETE', `/chats/${chat}/sandbox/saved`)).status).toBe(404);
      expect((await user.request('DELETE', `/chats/${chat}/sandbox/saved`)).status).toBe(200);
      expect((await run(chat, 'Start over.')).turn.status).toBe('completed');
      // Nothing of the earlier workspace is there.
      expect(await inSandbox(chat, 'ls /workspace/app /workspace/link 2>/dev/null | wc -l')).toBe('0');
      expect(older).toBeDefined();
    });

    it('removes the stored objects of a deleted chat', async () => {
      await run(chat, 'One more.');
      await inSandbox(chat, 'echo last > /workspace/last.txt');
      await lifecycle.save(chat, 'manual');
      const keys = (await snapshots(chat)).map((row) => row.key);
      expect(keys.length).toBeGreaterThan(0);
      expect(await store.get(keys[0] ?? '')).toBeDefined();
      expect((await user.request('DELETE', `/chats/${chat}`)).status).toBe(204);
      await lifecycle.sweep();
      for (const key of keys) expect(await store.get(key)).toBeUndefined();
    });
  });
});
