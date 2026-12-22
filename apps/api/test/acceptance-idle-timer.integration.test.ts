import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database } from '../src/database/database.js';
import { SnapshotStore } from '../src/sandbox/snapshot-store.js';
import { HarnessAgentRunner } from '../src/turns/harness-agent-runner.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, textOf, until } from './support/backend.js';
import { destroyLeftoverSandboxes, FIXTURE_COMMAND, LISTING_COMMAND, NO_POOL, sandboxContainers, sandboxes, sh } from './support/sandbox.js';
import { run as runCommand, RUN_DONE, ScriptedProvider, STAND_INS } from './support/scripted-provider.js';

/**
 * The idle stop as it happens in the product: nothing here calls the lifecycle. The application
 * is started with a short idle time and left alone until its own timer saves and removes the
 * chat's sandbox; then the chat goes on. Real sandbox, real Claude Code, real object store; the
 * model provider is the local script.
 *
 * The sweep runs once a minute and that interval is not configurable, so this file waits for it.
 */
const ANTHROPIC_CANARY = `canary-anthropic-${crypto.randomUUID()}`;
const IDLE_SECONDS = 20;
const FIRST = 'First question omega-41.';
const FOLLOW_UP = 'Second question sigma-52.';

interface View {
  status: string;
  lifecycle: { state: string; savedAt: string | null; error: string | null };
}
interface Turn {
  status: string;
  errorCode: string | null;
  finishedAt: string | null;
}

describe('an idle sandbox is stopped by the timer itself, and the chat goes on afterwards', () => {
  const config = testConfig({ ANTHROPIC_API_KEY: ANTHROPIC_CANARY, IDLE_SANDBOX_SECONDS: String(IDLE_SECONDS) });
  const provider = new ScriptedProvider();
  let api: TestApi;
  let user: TestUser;
  let chat = '';
  let firstSandbox = '';
  let listing = '';
  const followUpId = crypto.randomUUID();

  const row = async (): Promise<{ sandboxId: string | null; state: string }> =>
    (await api.database.query<{ sandboxId: string | null; state: string }>('select sandbox_id as "sandboxId", sandbox_state as state from chats where id = $1', [chat])).rows[0] ?? {
      sandboxId: null,
      state: 'missing',
    };
  const turns = (): Promise<Turn[]> => user.json<Turn[]>('GET', `/chats/${chat}/turns`);
  const view = (): Promise<View> => user.json<View>('GET', `/chats/${chat}/sandbox`);
  /** Straight to the sandbox, not through the API: reading files through the API counts as using the sandbox. */
  const inSandbox = async (sandboxId: string, command: string): Promise<string> => {
    const session = await sandboxes.attach(sandboxId);
    try {
      return await sh(session, command);
    } finally {
      await session.close();
    }
  };
  const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

  beforeAll(async () => {
    const before = new Database(config);
    await destroyLeftoverSandboxes(before);
    await before.close();
    await provider.start();
    await resetTestData(config);
    api = await startApi(config, new HarnessAgentRunner(sandboxes, config, STAND_INS, NO_POOL));
    user = await TestUser.signIn(api.url);
  });

  afterAll(async () => {
    if (chat !== '') await user.request('DELETE', `/chats/${chat}`);
    await api.close();
    await provider.stop();
  });

  it('saves the workspace, checks the stored copy and removes both containers, without being told to', async () => {
    chat = (await user.createChat('claude-code', 'claude-sonnet-5-5')).id;
    // The agent itself writes the files, through its shell tool.
    const chunks = await readStream(await user.send(chat, `${FIRST} ${runCommand(FIXTURE_COMMAND)}`));
    expect(textOf(chunks)).toBe(RUN_DONE);
    await until(async () => (await turns()).at(-1)?.status === 'completed', 30_000);
    const finishedAt = new Date((await turns()).at(-1)?.finishedAt ?? '').getTime();
    firstSandbox = (await row()).sandboxId ?? '';
    listing = await inSandbox(firstSandbox, LISTING_COMMAND);
    expect(listing).toContain('./src/deep/er/blob.bin');
    expect(listing).toMatch(/^d \d+ \d+ {2}\.\/empty-dir\/inner-empty$/m);
    expect(await sandboxContainers(firstSandbox)).toEqual([`sandbox-${firstSandbox}`, `sandbox-egress-${firstSandbox}`]);
    expect(await view()).toMatchObject({ status: 'ready', lifecycle: { state: 'running', savedAt: null, error: null } });

    // From here on the test only watches. The moment the save begins, a message is sent into it.
    let savingSeenAt = 0;
    let refused: { status: number; body: string } | undefined;
    await until(async () => {
      const { sandboxId, state } = await row();
      if (state === 'saving' && refused === undefined) {
        savingSeenAt = Date.now();
        const response = await user.send(chat, FOLLOW_UP, followUpId);
        refused = { status: response.status, body: await response.text() };
      }
      // A message that was let in instead would restore the sandbox; the assertions below then say so.
      return sandboxId === null || (refused !== undefined && refused.status !== 409);
    }, 200_000);

    // It was left alone for its idle time first, and stopped within the two sweeps after it.
    expect(savingSeenAt, 'the save was never seen in progress').toBeGreaterThan(0);
    expect(savingSeenAt - finishedAt).toBeGreaterThanOrEqual(IDLE_SECONDS * 1000 - 1000);
    expect(savingSeenAt - finishedAt).toBeLessThan((IDLE_SECONDS + 125) * 1000);

    // A message that arrives while the files are being saved is refused whole, to be sent again.
    expect(refused?.status).toBe(409);
    expect((JSON.parse(refused?.body ?? '{}') as { code?: string }).code).toBe('workspace_busy');
    const kept = await api.database.query('select 1 from messages where chat_id = $1 and id = $2', [chat, followUpId]);
    expect(kept.rowCount).toBe(0);
    expect((await turns()).map((turn) => turn.status)).toEqual(['completed']);

    // Gone for Docker and for the sandbox server alike.
    expect(await sandboxContainers(firstSandbox)).toEqual([]);
    expect(await sandboxes.inspect(firstSandbox)).toBeUndefined();

    // One stored copy, made for idleness, and the object in the store is the bytes that were recorded.
    const saved = await api.database.query<{ version: number; key: string; sha256: string; bytes: number; reason: string }>(
      'select version, object_key as key, sha256, bytes::int as bytes, reason from workspace_snapshots where chat_id = $1',
      [chat],
    );
    expect(saved.rows).toMatchObject([{ version: 1, reason: 'idle' }]);
    const object = await api.app.get(SnapshotStore).get(saved.rows[0]?.key ?? '');
    expect(object?.byteLength).toBe(saved.rows[0]?.bytes);
    expect(object?.byteLength).toBeGreaterThan(3_000_000);
    expect(createHash('sha256').update(object ?? new Uint8Array()).digest('hex')).toBe(saved.rows[0]?.sha256);

    const seen = await view();
    expect(seen).toMatchObject({ status: 'none', lifecycle: { state: 'stopped', error: null } });
    expect(new Date(seen.lifecycle.savedAt ?? 0).getTime()).toBeGreaterThanOrEqual(savingSeenAt - 5000);
  }, 300_000);

  it('restores every file into a new sandbox on the next message, byte for byte, and the conversation continues', async () => {
    const before = provider.modelRequests().length;
    // The same message that was refused during the save, sent again as the browser would.
    const response = await user.send(chat, FOLLOW_UP, followUpId);
    expect(response.status).toBe(200);
    // The script answers so when the earlier command and its result are in the agent's own history, as in any follow-up.
    expect(textOf(await readStream(response))).toBe(RUN_DONE);
    await until(async () => (await turns()).at(-1)?.status !== 'running', 30_000);
    expect((await turns()).map((turn) => [turn.status, turn.errorCode])).toEqual([
      ['completed', null],
      ['completed', null],
    ]);

    const restored = (await row()).sandboxId ?? '';
    expect(restored).not.toBe('');
    expect(restored).not.toBe(firstSandbox);
    expect(await sandboxContainers(restored)).toEqual([`sandbox-${restored}`, `sandbox-egress-${restored}`]);
    // Kinds, modes, sizes, link targets, names, every file's hash and the shared file: all as they were.
    expect(await inSandbox(restored, LISTING_COMMAND)).toBe(listing);
    expect(await inSandbox(restored, 'cd /workspace && ./run.sh again && [ src/index.ts -ef hard.ts ] && echo one-file')).toBe('ran-again\none-file');
    expect(await view()).toMatchObject({ status: 'ready', lifecycle: { state: 'running', error: null } });

    // The agent went on with its own session: nothing was pasted into it, and it got the new message once.
    const body = provider.modelRequests().slice(before).at(-1)?.body ?? '';
    expect(body).not.toMatch(/<conversation_so_far_[0-9a-f]{16}>/);
    expect(count(body, FIRST)).toBeGreaterThanOrEqual(1);
    expect(count(body, FOLLOW_UP)).toBe(1);
    const stored = await user.json<{ messages: Array<{ id: string; role: string }> }>('GET', `/chats/${chat}`);
    expect(stored.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(stored.messages.filter((message) => message.id === followUpId)).toHaveLength(1);
  });
});
