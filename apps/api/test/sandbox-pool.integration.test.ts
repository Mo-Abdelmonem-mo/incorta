import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Sessions } from '../src/auth/principal.js';
import { ORPHAN_GRACE_MS, POOL_METADATA_KEY, SandboxPool } from '../src/sandbox/sandbox-pool.js';
import { HarnessAgentRunner } from '../src/turns/harness-agent-runner.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, textOf, until } from './support/backend.js';
import { countInSandbox, credentialRules, inspectContainer, sandboxes, sh, TEST_DESTINATION } from './support/sandbox.js';
import { REPLY, ScriptedProvider, STAND_INS } from './support/scripted-provider.js';

/**
 * The warm pool with real sandboxes, the real harness and the real Claude Code CLI. The model
 * provider is a local script: nothing here calls a provider, and no time measured here says
 * anything about a real model.
 */
const CANARY = `canary-pool-${crypto.randomUUID()}`;
const ADMIN_EMAIL = 'pool-admin@example.test';
const ADMIN_PASSWORD = 'a synthetic test password';
const POOL_SIZE = 2;

interface TurnRow {
  status: string;
  sandbox_created: boolean;
  sandbox_pooled: boolean | null;
  sandbox_ready_ms: number;
  phase_ms: Record<string, number> | null;
}

describe('warm sandbox pool, with real sandboxes and a scripted provider', () => {
  const config = testConfig({ ANTHROPIC_API_KEY: CANARY, WARM_SANDBOXES: String(POOL_SIZE) });
  const provider = new ScriptedProvider();
  let api: TestApi;
  let port = 0;
  let admin: TestUser;
  const chatIds: Array<{ user: TestUser; id: string }> = [];

  // The runner is built before the application exists, so it reaches the pool through it.
  const start = async (): Promise<TestApi> => {
    const runner = new HarnessAgentRunner(sandboxes, config, STAND_INS, { take: (access) => api.app.get(SandboxPool).take(access) });
    // The same port after a restart, so that the signed-in visitors of this test still reach it.
    return startApi(config, runner, port, STAND_INS);
  };
  const waiting = async (): Promise<string[]> =>
    (await api.database.query<{ id: string }>('select sandbox_id as id from warm_sandboxes order by created_at')).rows.map((row) => row.id);
  const filled = (): Promise<void> => until(async () => (await waiting()).length === POOL_SIZE, 150_000);
  // The label the pool puts on what it creates, worked out the way the pool does.
  const owner = createHash('sha256').update(config.databaseUrl).digest('hex').slice(0, 16);
  const labelled = async (): Promise<string[]> => (await sandboxes.listByMetadata({ [POOL_METADATA_KEY]: owner })).map((sandbox) => sandbox.id);
  const sandboxOf = async (chatId: string): Promise<string> =>
    (await api.database.query<{ sandbox_id: string }>('select sandbox_id from chats where id = $1', [chatId])).rows[0]?.sandbox_id ?? '';
  const turnsOf = async (chatId: string): Promise<TurnRow[]> =>
    (await api.database.query<TurnRow>('select * from turns where chat_id = $1 order by started_at', [chatId])).rows;
  const newChat = async (user: TestUser): Promise<string> => {
    const { id } = await user.createChat('claude-code', 'claude-sonnet-5-5');
    chatIds.push({ user, id });
    return id;
  };

  beforeAll(async () => {
    await provider.start();
    await resetTestData(config);
    api = await start();
    port = Number(new URL(api.url).port);
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const signedIn = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
    if (signedIn === undefined) throw new Error('The administrator could not sign in.');
    admin = signedIn;
    await filled();
  });

  afterAll(async () => {
    for (const { user, id } of chatIds) await user.request('DELETE', `/chats/${id}`);
    await api.app.get(SandboxPool).drain();
    await api.close();
    await provider.stop();
  });

  it('keeps idle sandboxes that hold no credential, no file and no agent, under the usual limits', async () => {
    for (const id of await waiting()) {
      expect(await credentialRules(id)).toEqual({ credentials: [], bindings: [] });
      const session = await sandboxes.attach(id);
      try {
        expect(await countInSandbox(session, CANARY)).toBe('0');
        expect(await sh(session, 'ls -A /workspace | wc -l')).toBe('0');
        expect(await sh(session, 'pgrep -fc "[c]laude|[o]pencode" || true')).toBe('0');
        // Denied by default like any other sandbox: only the model destination is open.
        expect(await sh(session, 'curl -s -o /dev/null -m 5 -w "%{http_code}" https://example.com/ || true')).not.toBe('200');
      } finally {
        await session.close();
      }
      const { Config, HostConfig } = await inspectContainer(id);
      expect(Config.User).toBe('node');
      expect(HostConfig.Privileged).toBe(false);
      expect(HostConfig.NanoCpus).toBe(1_000_000_000);
      expect(HostConfig.Memory).toBe(2 * 1024 ** 3);
      expect(HostConfig.PidsLimit).toBe(512);
    }
  });

  it("gives a chat's first turn a pooled sandbox, then replaces it with a new one", async () => {
    const before = await waiting();
    const user = await TestUser.signIn(api.url);
    const chatId = await newChat(user);
    expect(textOf(await readStream(await user.send(chatId, 'Say hello.')))).toBe(REPLY);

    const sandboxId = await sandboxOf(chatId);
    expect(before).toContain(sandboxId);
    const [turn] = await turnsOf(chatId);
    expect(turn).toMatchObject({ status: 'completed', sandbox_created: true, sandbox_pooled: true });
    // Not a performance claim, only proof that nothing was created during the turn.
    expect(turn?.sandbox_ready_ms).toBeLessThan(3000);
    expect(Object.keys(turn?.phase_ms ?? {})).toEqual(
      expect.arrayContaining(['sandbox_ready', 'agent_session', 'prompt_ready', 'stream_open', 'first_event']),
    );
    // The credential was there for the turn and is gone again.
    expect(await credentialRules(sandboxId)).toEqual({ credentials: [], bindings: [] });

    await filled();
    const after = await waiting();
    expect(after).not.toContain(sandboxId);
    expect(after.filter((id) => !before.includes(id))).toHaveLength(1);

    // The follow-up turn stays in the chat's own sandbox and takes nothing from the pool.
    expect(textOf(await readStream(await user.send(chatId, 'Say hello again.')))).toBe(REPLY);
    expect(await sandboxOf(chatId)).toBe(sandboxId);
    expect((await turnsOf(chatId))[1]).toMatchObject({ status: 'completed', sandbox_created: false, sandbox_pooled: false });
    expect(await waiting()).toEqual(after);
  });

  it('gives chats that start at the same moment different sandboxes, with nothing shared between them', async () => {
    await filled();
    const before = await waiting();
    const users = await Promise.all([TestUser.signIn(api.url), TestUser.signIn(api.url), TestUser.signIn(api.url)]);
    const started = await Promise.all(users.map(async (user) => ({ user, chatId: await newChat(user) })));
    const chats = started.map(({ chatId }) => chatId);
    const replies = await Promise.all(started.map(async ({ user, chatId }) => textOf(await readStream(await user.send(chatId, 'Say hello.')))));
    expect(replies).toEqual([REPLY, REPLY, REPLY]);

    const ids = await Promise.all(chats.map((chatId) => sandboxOf(chatId)));
    expect(new Set(ids).size).toBe(3);
    const pooled = (await Promise.all(chats.map((chatId) => turnsOf(chatId)))).map((turns) => turns[0]?.sandbox_pooled);
    // Two were waiting; the third chat found the pool empty and created its own.
    expect(pooled.filter((value) => value === true)).toHaveLength(2);
    expect(pooled.filter((value) => value === false)).toHaveLength(1);
    expect(ids.filter((id) => before.includes(id))).toHaveLength(2);

    const [first, second] = await Promise.all([sandboxes.attach(ids[0] ?? ''), sandboxes.attach(ids[1] ?? '')]);
    try {
      await sh(first, 'echo private > /workspace/only-in-first.txt');
      expect(await sh(second, 'ls /workspace/only-in-first.txt 2>/dev/null | wc -l')).toBe('0');
      expect(await sh(second, 'pgrep -fc "[o]nly-in-first" || true')).toBe('0');
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
  });

  it('finds its waiting sandboxes again after a restart, and removes one that nothing owns', async () => {
    await filled();
    const before = await waiting();
    // What a crash between creating a sandbox and recording it leaves behind.
    const orphan = await sandboxes.create({ allowedHosts: [TEST_DESTINATION] }, undefined, { [POOL_METADATA_KEY]: owner });
    await orphan.close();
    const chatOwned = await sandboxOf(chatIds[0]?.id ?? '');

    await api.close();
    api = await start();
    // Left alone while it is young enough to be in the hands of an unfinished step.
    await filled();
    expect(await labelled()).toContain(orphan.id);
    await until(async () => !(await labelled()).includes(orphan.id), ORPHAN_GRACE_MS + 90_000);

    expect(await waiting()).toEqual(before);
    const alive = await labelled();
    expect(alive).toEqual(expect.arrayContaining([...before, chatOwned]));

    const user = await TestUser.signIn(api.url);
    const chatId = await newChat(user);
    expect(textOf(await readStream(await user.send(chatId, 'Say hello.')))).toBe(REPLY);
    expect(before).toContain(await sandboxOf(chatId));
  }, 400_000);

  it('removes every idle sandbox on an emergency stop, leaves chats their own, and refills only when turns are allowed', async () => {
    await filled();
    const idle = await waiting();
    const owned = await Promise.all(chatIds.map(({ id }) => sandboxOf(id)));

    expect((await admin.request('POST', '/admin/emergency-stop')).status).toBe(200);
    expect(await waiting()).toEqual([]);
    const alive = await labelled();
    expect(alive.filter((id) => idle.includes(id))).toEqual([]);
    // Sandboxes that chats took from the pool keep its label and are still there.
    expect(alive.length).toBeGreaterThan(0);
    expect(alive.filter((id) => !owned.includes(id))).toEqual([]);

    await api.app.get(SandboxPool).maintain();
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect(await waiting()).toEqual([]);
    const view = await admin.json<{ pool: { replenishing: boolean; target: number } }>('GET', '/admin/limits');
    expect(view.pool).toMatchObject({ target: POOL_SIZE, replenishing: false });

    expect((await admin.request('PUT', '/admin/pause', { paused: false })).status).toBe(200);
    await filled();
  });
});
