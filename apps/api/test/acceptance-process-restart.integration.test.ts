import { type ChildProcess, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { UIMessage } from 'ai';
import { createClient } from 'redis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Sessions } from '../src/auth/principal.js';
import { Database } from '../src/database/database.js';
import { readStream, resetTestData, testConfig, TestUser, textOf, until } from './support/backend.js';
import { credentialRules, destroyLeftoverSandboxes } from './support/sandbox.js';
import { REPLY, ScriptedProvider, SLOW } from './support/scripted-provider.js';

/**
 * The API as a separate operating-system process that is killed and started again. Not a second
 * application inside the test process: `test/support/api-process.ts` is spawned with Node, and
 * killed without warning, so no shutdown hook runs. What the second process knows it can only
 * have read from PostgreSQL and Redis.
 *
 * Observed: a circuit breaker opened by a scripted outage is still open in the new process and
 * then half-opens and closes by its own rules; chats, messages and a finished turn's record are
 * as they were; a turn that was running at the kill is reported as interrupted and charged its
 * reservation. Real sandboxes and Claude Code; the provider is the local script, which lives in
 * this test process and so outlives the API.
 */
const OVERRIDES = { ANTHROPIC_API_KEY: `canary-anthropic-${crypto.randomUUID()}`, IDLE_SANDBOX_SECONDS: '0' };
const ADMIN_EMAIL = 'restart-admin@example.test';
const ADMIN_PASSWORD = 'a synthetic test password';
const SONNET = 'claude-sonnet-5-5';
const HAIKU = 'claude-haiku-5-5';
const BREAKER_KEY = `anthropic/${SONNET}`;
const COOLDOWN_SECONDS = 60;
const API_DIRECTORY = fileURLToPath(new URL('..', import.meta.url));

interface Turn {
  id: string;
  status: string;
  errorCode: string | null;
  chargedMicroUsd: number | null;
  finishedAt: string | null;
}
interface Opened {
  messages: UIMessage[];
  activeTurn: { id: string } | null;
}
interface Breaker {
  key: string;
  state: string;
  failures: number;
  retryAt: string | null;
}
const messageText = (message: UIMessage | undefined): string => (message?.parts ?? []).map((part) => (part.type === 'text' ? part.text : '')).join('');

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (address === null || typeof address === 'string') throw new Error('No port.');
  return address.port;
}

describe('the API process is killed and started again', () => {
  const config = testConfig(OVERRIDES);
  const provider = new ScriptedProvider();
  const database = new Database(config);
  const redis = createClient({ url: config.redisUrl });
  let port = 0;
  let child: ChildProcess | undefined;
  let url = '';
  let admin: TestUser;
  let user: TestUser;
  let chatA = '';
  let chatB = '';
  let finishedBefore: Turn | undefined;
  let messagesBefore: UIMessage[] = [];
  let interruptedTurn = '';
  let sandboxB = '';
  let opened: Breaker | undefined;

  /** Starts the API process and waits until it listens. */
  const startProcess = async (): Promise<void> => {
    const output: string[] = [];
    const started = spawn(process.execPath, ['--import', 'tsx', 'test/support/api-process.ts'], {
      cwd: API_DIRECTORY,
      env: { ...process.env, TEST_API_PORT: String(port), TEST_API_OVERRIDES: JSON.stringify(OVERRIDES) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child = started;
    started.stdout.on('data', (piece: Buffer) => output.push(piece.toString()));
    started.stderr.on('data', (piece: Buffer) => output.push(piece.toString()));
    await until(() => {
      if (started.exitCode !== null) throw new Error(`The API process ended with ${started.exitCode}: ${output.join('').slice(-2000)}`);
      return output.join('').includes('API process listening on');
    }, 120_000);
    url = `http://127.0.0.1:${port}`;
  };
  /** Ends the process at once: no signal it could handle, no shutdown hook. */
  const killProcess = async (): Promise<void> => {
    const running = child;
    if (running === undefined || running.exitCode !== null) return;
    const exited = new Promise((resolve) => running.once('exit', resolve));
    running.kill('SIGKILL');
    await exited;
    child = undefined;
  };
  const turnsOf = (chatId: string): Promise<Turn[]> => user.json<Turn[]>('GET', `/chats/${chatId}/turns`);
  const breaker = async (): Promise<Breaker | undefined> =>
    (await admin.json<{ availability: Breaker[] }>('GET', '/admin/routing')).availability.find((entry) => entry.key === BREAKER_KEY);
  const storedBreaker = (): Promise<string | null> => redis.hGet(`${config.redisKeyPrefix}breakers`, BREAKER_KEY);
  const sonnetRequests = (): number => provider.modelRequests().filter((request) => request.model === SONNET).length;
  const say = async (chatId: string, text: string): Promise<{ status: number; code?: string; text: string; turn?: Turn | undefined }> => {
    const response = await user.send(chatId, text);
    if (response.status !== 200) return { status: response.status, code: ((await response.json()) as { code: string }).code, text: '' };
    const reply = textOf(await readStream(response));
    await until(async () => (await turnsOf(chatId)).at(-1)?.status !== 'running', 30_000);
    return { status: 200, text: reply, turn: (await turnsOf(chatId)).at(-1) };
  };

  beforeAll(async () => {
    await destroyLeftoverSandboxes(database);
    await provider.start();
    await resetTestData(config);
    await redis.connect();
    await new Sessions(database, config).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    port = await freePort();
    await startProcess();
    const signedIn = await TestUser.signInAs(url, ADMIN_EMAIL, ADMIN_PASSWORD);
    if (signedIn === undefined) throw new Error('The administrator could not sign in.');
    admin = signedIn;
    user = await TestUser.signIn(url);
    const route = (await admin.json<{ routes: { chat: Record<string, unknown> } }>('GET', '/admin/routing')).routes.chat;
    // One outage answer opens the breaker, and the agent does not repeat a failing request by itself.
    await admin.json('PUT', '/admin/routing/routes/chat', { ...route, allowedAgents: ['claude-code'], providerRetries: 0 });
    await admin.json('PUT', '/admin/routing/breaker', { failureThreshold: 1, cooldownSeconds: COOLDOWN_SECONDS });
  });

  afterAll(async () => {
    // Whichever process is alive removes the chats' sandboxes; if none is, they are removed here.
    if (child !== undefined && child.exitCode === null) for (const chatId of [chatA, chatB]) if (chatId !== '') await user.request('DELETE', `/chats/${chatId}`).catch(() => undefined);
    await killProcess();
    await destroyLeftoverSandboxes(database);
    redis.destroy();
    await database.close();
    await provider.stop();
  });

  it('is killed with an open breaker, a finished turn on record and a turn in the middle of its answer', async () => {
    chatA = (await user.createChat('claude-code', SONNET)).id;
    chatB = (await user.createChat('claude-code', HAIKU)).id;
    expect((await say(chatA, 'First question delta-11.')).text).toBe(REPLY);
    expect((await say(chatB, 'First question gamma-22.')).text).toBe(REPLY);
    finishedBefore = (await turnsOf(chatA)).at(-1);
    messagesBefore = (await user.json<Opened>('GET', `/chats/${chatA}`)).messages;
    expect(finishedBefore).toMatchObject({ status: 'completed', chargedMicroUsd: config.turns.reservationMicroUsd });
    sandboxB = (await database.query<{ id: string }>('select sandbox_id as id from chats where id = $1', [chatB])).rows[0]?.id ?? '';

    // One scripted outage of the model: the turn fails, and the breaker opens.
    provider.down.add(SONNET);
    const failed = await say(chatA, 'Second question delta-12.');
    provider.down.delete(SONNET);
    expect([failed.turn?.status, failed.turn?.errorCode]).toEqual(['failed', 'provider_unavailable']);
    opened = await breaker();
    expect(opened).toMatchObject({ state: 'open', failures: 1 });
    // The provider answers again from here on; only the breaker keeps the model away.
    const before = sonnetRequests();
    expect(await say(chatA, 'Third question delta-13.')).toMatchObject({ status: 503, code: 'model_unavailable' });
    expect(sonnetRequests()).toBe(before);
    // The state is written to Redis in the background; the kill waits for it to be there.
    await until(async () => (await storedBreaker()) !== null, 10_000);
    expect(JSON.parse((await storedBreaker()) ?? '{}')).toMatchObject({ failures: 1, openedAt: new Date(opened?.retryAt ?? 0).getTime() - COOLDOWN_SECONDS * 1000 });

    // A turn on the other model is in the middle of its answer.
    const stream = await user.send(chatB, `${SLOW} Tell me a long story.`);
    interruptedTurn = stream.headers.get('x-turn-id') ?? '';
    const reading = readStream(stream).catch(() => []);
    await until(async () => messageText((await user.json<Opened>('GET', `/chats/${chatB}`)).messages.at(-1)).includes('Hello'), 60_000);

    await killProcess();
    await reading;
    // With no process there is nobody to say otherwise: the turn is still on record as running, its reservation held.
    const left = await database.query<{ status: string; charged: string | null; reserved: number }>(
      'select status, charged_microusd as charged, reserved_microusd::int as reserved from turns where id = $1',
      [interruptedTurn],
    );
    expect(left.rows).toEqual([{ status: 'running', charged: null, reserved: config.turns.reservationMicroUsd }]);
  });

  it('starts again: the breaker is still open, the records are as they were, and the cut-off turn is reported as interrupted', async () => {
    await startProcess();

    // The new process was never told about the outage; it read the breaker from Redis.
    const after = await breaker();
    expect(Date.now(), 'the restart took longer than the cool-down, so this run shows nothing about it').toBeLessThan(new Date(opened?.retryAt ?? 0).getTime());
    expect(after).toEqual(opened);
    const before = sonnetRequests();
    expect(await say(chatA, 'Third question delta-13.')).toMatchObject({ status: 503, code: 'model_unavailable' });
    expect(sonnetRequests()).toBe(before);

    // Chats, messages and the finished turn's record.
    const listed = await user.json<Array<{ id: string }>>('GET', '/chats');
    expect(listed.map((chat) => chat.id).sort()).toEqual([chatA, chatB].sort());
    expect((await user.json<Opened>('GET', `/chats/${chatA}`)).messages.slice(0, messagesBefore.length)).toEqual(messagesBefore);
    expect((await turnsOf(chatA)).find((turn) => turn.id === finishedBefore?.id)).toEqual(finishedBefore);

    // The turn that lost its process: said to be interrupted, charged its reservation, holding nothing.
    const cut = (await turnsOf(chatB)).find((turn) => turn.id === interruptedTurn);
    expect(cut).toMatchObject({ status: 'interrupted', errorCode: 'api_stopping', chargedMicroUsd: config.turns.reservationMicroUsd });
    expect(cut?.finishedAt).not.toBeNull();
    const chat = await user.json<Opened>('GET', `/chats/${chatB}`);
    expect(chat.activeTurn).toBeNull();
    expect(messageText(chat.messages.at(-1))).toContain('Hello');
    expect((await user.request('GET', `/chats/${chatB}/stream`)).status).toBe(204);
    const held = await database.query(`select 1 from turns where status in ('running', 'awaiting_answer') or charged_microusd is null`);
    expect(held.rowCount).toBe(0);
    // The credential the dead process had placed with the sandbox's broker was taken away at the start.
    expect(await credentialRules(sandboxB)).toEqual({ credentials: [], bindings: [] });
    const settled = provider.modelRequests().length;
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect(provider.modelRequests().length).toBe(settled);

    // Nothing was run again by itself, and the chat takes the next message in the sandbox it had.
    expect((await turnsOf(chatB)).map((turn) => turn.status)).toEqual(['completed', 'interrupted']);
    const next = await say(chatB, 'Third question gamma-24.');
    expect([next.status, next.turn?.status, next.text]).toEqual([200, 'completed', REPLY]);
    expect((await database.query<{ id: string }>('select sandbox_id as id from chats where id = $1', [chatB])).rows[0]?.id).toBe(sandboxB);
  });

  it('half-opens when the cool-down is over, lets one turn through, and closes when that turn works', async () => {
    const retryAt = new Date(opened?.retryAt ?? 0).getTime();
    await until(() => Date.now() > retryAt + 500, COOLDOWN_SECONDS * 1000 + 5000);
    expect(await breaker()).toMatchObject({ state: 'half_open', failures: 1, retryAt: null });

    const before = sonnetRequests();
    const probe = await say(chatA, 'Fourth question delta-14.');
    expect([probe.status, probe.turn?.status, probe.text]).toEqual([200, 'completed', REPLY]);
    expect(sonnetRequests()).toBeGreaterThan(before);
    expect(await breaker()).toMatchObject({ state: 'closed', failures: 0, retryAt: null });
    await until(async () => (await storedBreaker()) === null, 10_000);
  });
});
