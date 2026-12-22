import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Sessions } from '../src/auth/principal.js';
import { SandboxPool } from '../src/sandbox/sandbox-pool.js';
import { HarnessAgentRunner } from '../src/turns/harness-agent-runner.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, textOf, until } from './support/backend.js';
import { sandboxes } from './support/sandbox.js';
import { REPLY, ScriptedProvider, STAND_INS } from './support/scripted-provider.js';

/**
 * The first turn of a chat started from each profile, in a sandbox that was waiting for it: real
 * sandboxes, the real pool and the real agent CLIs, with a local script as the model provider.
 */
const ADMIN_EMAIL = 'pool-profiles-admin@example.test';
const ADMIN_PASSWORD = 'a synthetic test password';
/** The target for a pooled hand-over. It takes about a tenth of a second, so a busy machine has room. */
const READY_TARGET_MS = 1000;

interface Profile {
  id: string;
  agentId: string;
  modelId: string;
  effort: string | null;
}
interface TurnRow {
  status: string;
  sandbox_pooled: boolean | null;
  sandbox_ready_ms: number;
}

describe('a chat started from a profile, with a waiting sandbox and a scripted provider', () => {
  const config = testConfig({
    ANTHROPIC_API_KEY: `canary-anthropic-${crypto.randomUUID()}`,
    OPENAI_API_KEY: `canary-openai-${crypto.randomUUID()}`,
    OPENAI_SPEND_LIMIT_USD: '5',
    WARM_SANDBOXES: '1',
  });
  const provider = new ScriptedProvider();
  let api: TestApi;
  let admin: TestUser;
  let user: TestUser;
  let defaultRoute: Record<string, unknown>;
  const chatIds: string[] = [];
  const readyMs: number[] = [];

  beforeAll(async () => {
    await provider.start();
    await resetTestData(config);
    // The runner is built before the application exists, so it reaches the pool through it.
    api = await startApi(config, new HarnessAgentRunner(sandboxes, config, STAND_INS, { take: (access) => api.app.get(SandboxPool).take(access) }), 0, STAND_INS);
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const signedIn = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
    if (signedIn === undefined) throw new Error('The administrator could not sign in.');
    admin = signedIn;
    user = await TestUser.signIn(api.url);
    defaultRoute = (await admin.json<{ routes: { chat: Record<string, unknown> } }>('GET', '/admin/routing')).routes.chat;
  });

  afterAll(async () => {
    for (const chatId of chatIds) await user.request('DELETE', `/chats/${chatId}`);
    await api.app.get(SandboxPool).drain();
    await api.close();
    await provider.stop();
  });

  it.each(['fast', 'balanced', 'quality', 'economy'])("%s: the model request carries the profile's effort", async (id) => {
    const profiles = await user.json<Profile[]>('GET', '/agents/profiles');
    expect(profiles).toHaveLength(4);
    const profile = profiles.find((each) => each.id === id);
    if (profile === undefined) throw new Error(`There is no profile ${id}.`);
    expect(profile.effort).toMatch(/^(low|medium|high)$/);
    // Chats without a profile get another effort, so the one that arrives can only be the profile's.
    await admin.json('PUT', '/admin/routing/routes/chat', { ...defaultRoute, effort: profile.effort === 'high' ? 'low' : 'high' });
    await until(async () => (await api.database.query('select 1 from warm_sandboxes')).rowCount === 1, 120_000);

    const chat = await user.json<{ id: string }>('POST', '/chats', { agentId: profile.agentId, modelId: profile.modelId, profileId: id });
    chatIds.push(chat.id);
    const before = provider.modelRequests().length;
    expect(textOf(await readStream(await user.send(chat.id, 'Say hello.')))).toBe(REPLY);

    const requests = provider.modelRequests().slice(before).map(({ body }) => JSON.parse(body) as { model: string; reasoning?: { effort?: string }; output_config?: { effort?: string } });
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) expect([request.model, request.reasoning?.effort ?? request.output_config?.effort]).toEqual([profile.modelId, profile.effort]);
    const usage = await user.json<Array<{ runtime: { profileId: string | null; effort: string | null } | null }>>('GET', `/chats/${chat.id}/turns`);
    expect(usage).toMatchObject([{ runtime: { profileId: id, effort: profile.effort } }]);

    const [turn] = (await api.database.query<TurnRow>('select status, sandbox_pooled, sandbox_ready_ms from turns where chat_id = $1', [chat.id])).rows;
    expect(turn).toMatchObject({ status: 'completed', sandbox_pooled: true });
    readyMs.push(turn?.sandbox_ready_ms ?? Number.POSITIVE_INFINITY);
  });

  it('had each waiting sandbox ready for its chat in under a second', () => {
    console.log(`[pooled-ready] ${JSON.stringify(readyMs)}`);
    expect(readyMs).toHaveLength(4);
    expect(readyMs.filter((ms) => ms >= READY_TARGET_MS)).toEqual([]);
  });
});
