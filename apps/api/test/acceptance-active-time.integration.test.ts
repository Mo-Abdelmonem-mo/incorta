import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Sessions } from '../src/auth/principal.js';
import { Database } from '../src/database/database.js';
import { HarnessAgentRunner } from '../src/turns/harness-agent-runner.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, textOf, until } from './support/backend.js';
import { destroyLeftoverSandboxes, NO_POOL, sandboxes } from './support/sandbox.js';
import { ASK, REPLY, ScriptedProvider, STAND_INS } from './support/scripted-provider.js';

/**
 * "Active" time against a real clock: Claude Code asks the user a question, the answer comes
 * after a measured delay, and the turn's record must show that delay as waiting and leave it
 * out of the active time. The delay is longer than the whole working time a turn is allowed, so
 * a turn that completes also shows the deadline was not running during the wait.
 *
 * `admin.backend.test.ts` checks the same sums with a scripted runner and a 400 ms wait. Only
 * Claude Code is scripted to ask a question; OpenCode and Codex are not shown here.
 */
const ANTHROPIC_CANARY = `canary-anthropic-${crypto.randomUUID()}`;
const ADMIN_EMAIL = 'time-admin@example.test';
const ADMIN_PASSWORD = 'a synthetic test password';
const MAX_TURN_SECONDS = 30;
const DELAY_MS = 32_000;

interface Usage {
  id: string;
  status: string;
  errorCode: string | null;
  startedAt: string;
  finishedAt: string | null;
  activeMs: number | null;
  waitingMs: number;
}
interface Opened {
  activeTurn: { id: string; status: string; pendingQuestion: { toolCallId: string } | null } | null;
}

describe('the time a turn spent waiting for the user is not counted as active time', () => {
  const config = testConfig({ ANTHROPIC_API_KEY: ANTHROPIC_CANARY, IDLE_SANDBOX_SECONDS: '0', MAX_TURN_SECONDS: String(MAX_TURN_SECONDS) });
  const provider = new ScriptedProvider();
  let api: TestApi;
  let admin: TestUser;
  let user: TestUser;
  let chat = '';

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
  });

  afterAll(async () => {
    if (chat !== '') await user.request('DELETE', `/chats/${chat}`);
    await api.close();
    await provider.stop();
  });

  it('records a measured wait as waiting, leaves it out of the active time, and does not run the deadline during it', async () => {
    chat = (await user.createChat('claude-code', 'claude-sonnet-5-5')).id;
    // The sandbox and the agent exist before the turn that is measured.
    expect(textOf(await readStream(await user.send(chat, 'Say hello.')))).toBe(REPLY);

    const sentAt = Date.now();
    const stream = await user.send(chat, `${ASK} Pick a colour.`);
    const opened = (): Promise<Opened> => user.json<Opened>('GET', `/chats/${chat}`);
    await until(async () => (await opened()).activeTurn?.status === 'awaiting_answer', 60_000);
    const askedSeenAt = Date.now();
    const { activeTurn } = await opened();

    await new Promise((resolve) => setTimeout(resolve, DELAY_MS));
    const answeredAt = Date.now();
    const posted = await user.request('POST', `/chats/${chat}/turns/${activeTurn?.id ?? ''}/answer`, {
      toolCallId: activeTurn?.pendingQuestion?.toolCallId,
      output: { action: 'answered', answers: { q1: { optionIds: [], freeform: 'Blue' } } },
    });
    expect(posted.status).toBe(204);
    const chunks = await readStream(stream);
    const endedAt = Date.now();
    expect(chunks.at(-1)).toEqual({ type: 'finish' });
    expect(textOf(chunks)).toContain('Thanks, noted.');

    await until(async () => (await user.json<Usage[]>('GET', `/chats/${chat}/turns`)).at(-1)?.status === 'completed', 30_000);
    const usage = (await user.json<Usage[]>('GET', `/chats/${chat}/turns`)).at(-1);
    if (usage?.activeMs === null || usage?.activeMs === undefined) throw new Error('The turn has no active time.');
    const total = new Date(usage.finishedAt ?? '').getTime() - new Date(usage.startedAt).getTime();
    const observedWait = answeredAt - askedSeenAt;
    console.log(`[active-time] ${JSON.stringify({ observedWaitMs: observedWait, waitingMs: usage.waitingMs, activeMs: usage.activeMs, totalMs: total, wallMs: endedAt - sentAt })}`);

    // The wait began no later than it was seen and ended no earlier than the answer was sent.
    expect(observedWait).toBeGreaterThanOrEqual(DELAY_MS);
    expect(usage.waitingMs).toBeGreaterThanOrEqual(observedWait);
    // And it is not padded: at most the time it took this test to notice the question and to post the answer.
    expect(usage.waitingMs).toBeLessThan(observedWait + 1500);
    // Active time is the rest of the turn and nothing else.
    expect(Math.abs(usage.activeMs - (total - usage.waitingMs))).toBeLessThanOrEqual(1);
    expect(usage.activeMs).toBeGreaterThan(0);
    expect(usage.activeMs).toBeLessThanOrEqual(endedAt - sentAt - observedWait);
    // The turn worked for less than its deadline although it lasted longer than it.
    expect(total).toBeGreaterThan(MAX_TURN_SECONDS * 1000);
    expect(usage.activeMs).toBeLessThan(MAX_TURN_SECONDS * 1000);
    expect([usage.status, usage.errorCode]).toEqual(['completed', null]);

    // The column itself, and the control center, say the same.
    const row = await api.database.query<{ waitingMs: number }>('select waiting_ms::int as "waitingMs" from turns where id = $1', [usage.id]);
    expect(row.rows[0]?.waitingMs).toBe(usage.waitingMs);
    const overview = await admin.json<{ recentTurns: Usage[] }>('GET', '/admin/overview?days=1');
    expect(overview.recentTurns.find((turn) => turn.id === usage.id)).toMatchObject({ activeMs: usage.activeMs, waitingMs: usage.waitingMs });
  });
});
