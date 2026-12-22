import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Sessions } from '../src/auth/principal.js';
import { Database } from '../src/database/database.js';
import { SnapshotStore } from '../src/sandbox/snapshot-store.js';
import { exportWorkspace } from '../src/sandbox/workspace-archive.js';
import { HarnessAgentRunner } from '../src/turns/harness-agent-runner.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, textOf, until } from './support/backend.js';
import { destroyLeftoverSandboxes, NO_POOL, sandboxContainers, sandboxes, sh } from './support/sandbox.js';
import { REPLY, run as runCommand, RUN_DONE, ScriptedProvider, SLOW, STAND_INS } from './support/scripted-provider.js';

/**
 * The control center's sandbox actions, pressed against real sandboxes: save now, stop, delete.
 * `operations.backend.test.ts` checks the same routes against a stand-in lifecycle; here the
 * containers, the stored objects and what the chat's owner sees afterwards are looked at.
 */
const ANTHROPIC_CANARY = `canary-anthropic-${crypto.randomUUID()}`;
const ADMIN_EMAIL = 'sandbox-admin@example.test';
const ADMIN_PASSWORD = 'a synthetic test password';
const DATA = '/workspace/app/data.txt';

interface View {
  status: string;
  lifecycle: { state: string; savedAt: string | null; error: string | null };
}
interface Snapshot {
  version: number;
  bytes: number;
  entries: number;
}
interface Listed {
  kind: string;
  sandboxId: string | null;
  chatId: string | null;
  ownerId: string | null;
  lifecycle: string;
  runtimeState: string | null;
  activeTurnId: string | null;
  agentId: string | null;
  modelId: string | null;
  turns: number;
  usageCostMicroUsd: number;
  createdAt: string | null;
  snapshot: (Snapshot & { reason: string }) | null;
}

describe('an administrator saves, stops and deletes real sandboxes', () => {
  const config = testConfig({ ANTHROPIC_API_KEY: ANTHROPIC_CANARY, IDLE_SANDBOX_SECONDS: '0' });
  const provider = new ScriptedProvider();
  let api: TestApi;
  let store: SnapshotStore;
  let admin: TestUser;
  let user: TestUser;
  let chat = '';
  const chats: string[] = [];

  const sandboxOf = async (chatId: string): Promise<string> =>
    (await api.database.query<{ sandbox_id: string | null }>('select sandbox_id from chats where id = $1', [chatId])).rows[0]?.sandbox_id ?? '';
  const inSandbox = async (sandboxId: string, command: string): Promise<string> => {
    const session = await sandboxes.attach(sandboxId);
    try {
      return await sh(session, command);
    } finally {
      await session.close();
    }
  };
  const turnStatus = async (chatId: string): Promise<string | undefined> => (await user.json<Array<{ status: string }>>('GET', `/chats/${chatId}/turns`)).at(-1)?.status;
  const say = async (chatId: string, text: string): Promise<{ text: string; body: string }> => {
    const before = provider.modelRequests().length;
    const response = await user.send(chatId, text);
    if (response.status !== 200) throw new Error(`The turn was refused: ${response.status} ${await response.text()}`);
    const reply = textOf(await readStream(response));
    await until(async () => (await turnStatus(chatId)) !== 'running', 30_000);
    return { text: reply, body: provider.modelRequests().slice(before).at(-1)?.body ?? '' };
  };
  const view = (chatId: string): Promise<View> => user.json<View>('GET', `/chats/${chatId}/sandbox`);
  const listed = async (chatId: string): Promise<Listed | undefined> =>
    (await admin.json<{ snapshotsAvailable: boolean; sandboxes: Listed[] }>('GET', '/admin/sandboxes')).sandboxes.find((item) => item.chatId === chatId);
  const snapshots = async (chatId: string): Promise<Array<{ version: number; key: string; sha256: string; bytes: number; reason: string }>> =>
    (
      await api.database.query<{ version: number; key: string; sha256: string; bytes: number; reason: string }>(
        'select version, object_key as key, sha256, bytes::int as bytes, reason from workspace_snapshots where chat_id = $1 order by version',
        [chatId],
      )
    ).rows;
  const audits = async (action: string, chatId: string): Promise<Array<{ detail: unknown; actor: string | null }>> =>
    (
      await api.database.query<{ detail: unknown; actor: string | null }>(
        `select audit_log.detail, users.email as actor from audit_log left join users on users.id = audit_log.actor_id
         where audit_log.action = $1 and audit_log.target = $2 order by audit_log.id`,
        [action, chatId],
      )
    ).rows;
  const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

  beforeAll(async () => {
    const before = new Database(config);
    await destroyLeftoverSandboxes(before);
    await before.close();
    await provider.start();
    await resetTestData(config);
    api = await startApi(config, new HarnessAgentRunner(sandboxes, config, STAND_INS, NO_POOL));
    store = api.app.get(SnapshotStore);
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const signedIn = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
    if (signedIn === undefined) throw new Error('The administrator could not sign in.');
    admin = signedIn;
    user = await TestUser.signIn(api.url);
  });

  afterAll(async () => {
    for (const chatId of chats) await user.request('DELETE', `/chats/${chatId}`);
    await api.close();
    await provider.stop();
  });

  it('refuses all three actions to the chat\'s own owner, who is not an administrator, and does nothing', async () => {
    chat = (await user.createChat('claude-code', 'claude-sonnet-5-5')).id;
    chats.push(chat);
    const made = await say(chat, `First question rho-17. ${runCommand(`mkdir -p /workspace/app && printf version-A > ${DATA} && head -c 200000 /dev/urandom > /workspace/app/blob.bin`)}`);
    expect(made.text).toBe(RUN_DONE);
    const sandboxId = await sandboxOf(chat);

    for (const [method, path] of [
      ['POST', `/admin/sandboxes/${chat}/snapshot`],
      ['POST', `/admin/sandboxes/${chat}/stop`],
      ['DELETE', `/admin/sandboxes/${chat}`],
      ['GET', '/admin/sandboxes'],
    ] as const) {
      expect([method, path, (await user.request(method, path)).status]).toEqual([method, path, 403]);
      expect([method, path, (await fetch(`${api.url}/api${path}`, { method })).status]).toEqual([method, path, 401]);
    }
    expect(await sandboxOf(chat)).toBe(sandboxId);
    expect(await sandboxContainers(sandboxId)).toHaveLength(2);
    expect(await snapshots(chat)).toEqual([]);
    for (const action of ['sandbox_snapshot', 'sandbox_stop', 'sandbox_delete']) expect(await audits(action, chat)).toEqual([]);
  });

  it('saves a workspace now: the sandbox keeps running and the stored object is the workspace as it is', async () => {
    const sandboxId = await sandboxOf(chat);
    expect(await listed(chat)).toMatchObject({ kind: 'chat', sandboxId, lifecycle: 'running', runtimeState: 'Running', activeTurnId: null, snapshot: null });
    expect(await listed(chat)).not.toHaveProperty('chatTitle');
    // What works in it, what the chat has cost so far and how old it is, next to who owns it.
    const cost = (await user.json<Array<{ usageCostMicroUsd: number | null }>>('GET', `/chats/${chat}/turns`)).reduce((sum, turn) => sum + (turn.usageCostMicroUsd ?? 0), 0);
    expect(cost).toBeGreaterThan(0);
    expect(await listed(chat)).toMatchObject({ agentId: 'claude-code', modelId: 'claude-sonnet-5-5', turns: 1, usageCostMicroUsd: cost, ownerId: expect.any(String) as string });
    const ageMs = Date.now() - Date.parse((await listed(chat))?.createdAt ?? '');
    expect(ageMs).toBeGreaterThan(0);
    expect(ageMs).toBeLessThan(10 * 60_000);

    const response = await admin.request('POST', `/admin/sandboxes/${chat}/snapshot`);
    expect(response.status).toBe(200);
    const saved = (await response.json()) as Snapshot;
    // The three things the agent made, and the directory its adapter made for the session.
    const entries = Number(await inSandbox(sandboxId, 'find /workspace -mindepth 1 | wc -l'));
    expect(entries).toBeGreaterThanOrEqual(3);
    expect(saved).toMatchObject({ version: 1, entries });

    expect(await sandboxOf(chat)).toBe(sandboxId);
    expect(await sandboxContainers(sandboxId)).toHaveLength(2);
    const [record] = await snapshots(chat);
    expect(record).toMatchObject({ version: 1, reason: 'admin', bytes: saved.bytes });
    const object = await store.get(record?.key ?? '');
    expect(sha256(object ?? new Uint8Array())).toBe(record?.sha256);
    // Packed again now, the workspace is the same archive. Compared unpacked: gzip stamps each archive with its time.
    const session = await sandboxes.attach(sandboxId);
    const fresh = await exportWorkspace(session, config.sandbox.archive).finally(() => session.close());
    expect(fresh.summary.entries).toBe(saved.entries);
    expect(sha256(gunzipSync(object ?? new Uint8Array()))).toBe(sha256(gunzipSync(fresh.archive)));

    expect(await audits('sandbox_snapshot', chat)).toEqual([{ actor: ADMIN_EMAIL, detail: { sandboxId, outcome: 'ok', version: 1, bytes: saved.bytes, entries } }]);
    expect(await listed(chat)).toMatchObject({ sandboxId, lifecycle: 'running', snapshot: { version: 1, reason: 'admin' } });
    const seen = await view(chat);
    expect(seen).toMatchObject({ status: 'ready', lifecycle: { state: 'running', error: null } });
    expect(seen.lifecycle.savedAt).not.toBeNull();
  });

  it('deletes a sandbox without saving: the containers go, the copy saved earlier stays, and the owner continues from it', async () => {
    const sandboxId = await sandboxOf(chat);
    // Changed after the save, so what comes back shows which state was kept.
    await inSandbox(sandboxId, `printf version-B > ${DATA} && echo never-saved > /workspace/unsaved.txt`);
    const before = await snapshots(chat);

    expect((await admin.request('DELETE', `/admin/sandboxes/${chat}`)).status).toBe(204);
    expect(await sandboxContainers(sandboxId)).toEqual([]);
    expect(await sandboxes.inspect(sandboxId)).toBeUndefined();
    expect(await sandboxOf(chat)).toBe('');
    expect(await audits('sandbox_delete', chat)).toEqual([{ actor: ADMIN_EMAIL, detail: { sandboxId, outcome: 'ok' } }]);

    // The record and the object of the earlier save are untouched, and so are the chat and its messages.
    expect(await snapshots(chat)).toEqual(before);
    expect(sha256((await store.get(before[0]?.key ?? '')) ?? new Uint8Array())).toBe(before[0]?.sha256);
    expect(await listed(chat)).toMatchObject({ sandboxId: null, lifecycle: 'stopped', runtimeState: null, snapshot: { version: 1 } });
    expect(await view(chat)).toMatchObject({ status: 'none', lifecycle: { state: 'stopped', error: null } });
    const stored = await user.json<{ messages: Array<{ role: string }> }>('GET', `/chats/${chat}`);
    expect(stored.messages.map((message) => message.role)).toEqual(['user', 'assistant']);

    const next = await say(chat, 'Second question tau-28.');
    // The script answers so when the earlier command and its result are in the agent's own history: its session came back with the files.
    expect(next.text).toBe(RUN_DONE);
    const restored = await sandboxOf(chat);
    expect(restored).not.toBe(sandboxId);
    expect(await inSandbox(restored, `cat ${DATA}; echo; ls /workspace/unsaved.txt 2>/dev/null | wc -l`)).toBe('version-A\n0');
    expect(next.body).toContain('First question rho-17.');
    expect(await view(chat)).toMatchObject({ status: 'ready', lifecycle: { state: 'running' } });
  });

  it('refuses to stop a sandbox while its chat runs a turn, and records the refusal', async () => {
    const sandboxId = await sandboxOf(chat);
    const stream = await user.send(chat, `${SLOW} Take your time.`);
    const turnId = stream.headers.get('x-turn-id') ?? '';
    await until(async () => (await listed(chat))?.activeTurnId === turnId, 30_000);

    const refused = await admin.request('POST', `/admin/sandboxes/${chat}/stop`);
    expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([409, 'turn_in_progress']);
    expect(await sandboxContainers(sandboxId)).toHaveLength(2);
    expect(await audits('sandbox_stop', chat)).toEqual([{ actor: ADMIN_EMAIL, detail: { sandboxId, outcome: 'turn_in_progress' } }]);

    expect((await user.request('POST', `/chats/${chat}/turns/${turnId}/stop`)).status).toBe(204);
    await readStream(stream);
    expect(await sandboxOf(chat)).toBe(sandboxId);
  });

  it('stops a sandbox: saved first, checked, then both containers removed, and the owner continues with the files', async () => {
    const sandboxId = await sandboxOf(chat);
    await inSandbox(sandboxId, `printf version-C > ${DATA}`);

    const response = await admin.request('POST', `/admin/sandboxes/${chat}/stop`);
    expect(response.status).toBe(200);
    const saved = (await response.json()) as Snapshot;
    expect(saved.version).toBe(2);
    expect(await sandboxContainers(sandboxId)).toEqual([]);
    expect(await sandboxes.inspect(sandboxId)).toBeUndefined();

    const records = await snapshots(chat);
    expect(records.map((row) => [row.version, row.reason])).toEqual([
      [1, 'admin'],
      [2, 'admin'],
    ]);
    const object = await store.get(records[1]?.key ?? '');
    expect(object?.byteLength).toBe(saved.bytes);
    expect(sha256(object ?? new Uint8Array())).toBe(records[1]?.sha256);
    expect(gunzipSync(object ?? new Uint8Array()).toString('latin1')).toContain('version-C');
    expect((await audits('sandbox_stop', chat)).at(-1)).toEqual({ actor: ADMIN_EMAIL, detail: { sandboxId, outcome: 'ok', version: 2, bytes: saved.bytes, entries: saved.entries } });
    expect(await listed(chat)).toMatchObject({ sandboxId: null, lifecycle: 'stopped', snapshot: { version: 2 } });
    expect(await view(chat)).toMatchObject({ status: 'none', lifecycle: { state: 'stopped', error: null } });

    const next = await say(chat, 'Third question phi-39.');
    expect(next.text).toBe(RUN_DONE);
    const restored = await sandboxOf(chat);
    expect(restored).not.toBe(sandboxId);
    expect(await inSandbox(restored, `cat ${DATA}`)).toBe('version-C');
    expect(next.body).toContain('Second question tau-28.');
  });

  it('deletes a sandbox that was never saved: the chat stays, its files do not', async () => {
    const other = (await user.createChat('claude-code', 'claude-sonnet-5-5')).id;
    chats.push(other);
    await say(other, `Fourth question chi-40. ${runCommand('echo only-copy > /workspace/only.txt')}`);
    const sandboxId = await sandboxOf(other);

    expect((await admin.request('DELETE', `/admin/sandboxes/${other}`)).status).toBe(204);
    expect(await sandboxContainers(sandboxId)).toEqual([]);
    expect(await snapshots(other)).toEqual([]);
    expect(await view(other)).toMatchObject({ status: 'none', lifecycle: { state: 'none', savedAt: null } });
    // Deleting again finds nothing to delete, and says so.
    const again = await admin.request('DELETE', `/admin/sandboxes/${other}`);
    expect([again.status, ((await again.json()) as { code: string }).code]).toEqual([404, 'sandbox_not_found']);

    const next = await say(other, 'Fifth question psi-51.');
    expect(next.text).toBe(REPLY);
    // Deleted without saving, so the new workspace is empty.
    expect(await inSandbox(await sandboxOf(other), "find /workspace -mindepth 1 | wc -l; find /workspace -name only.txt | wc -l")).toBe('0\n0');
    expect(next.body).toContain('Fourth question chi-40.');
  });
});
