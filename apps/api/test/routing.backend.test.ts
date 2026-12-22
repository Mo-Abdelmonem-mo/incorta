import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Sessions } from '../src/auth/principal.js';
import { Availability } from '../src/turns/availability.js';
import { TurnEvents } from '../src/turns/turn-events.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, textOf, TestUser, until } from './support/backend.js';
import { ScriptedRunner } from './support/scripted-runner.js';

const ADMIN_EMAIL = 'routing-admin@example.test';
const ADMIN_PASSWORD = 'a synthetic test password';

const SONNET = 'claude-sonnet-5-5';
const HAIKU = 'claude-haiku-5-5';
const CLAUDE_SONNET = { agentId: 'claude-code', modelId: SONNET };
const CLAUDE_HAIKU = { agentId: 'claude-code', modelId: HAIKU };
const routed = (agentId: string, modelId: string): { agentId: string; providerId: string; modelId: string } => ({ agentId, providerId: 'anthropic', modelId });

interface Route {
  enabled: boolean;
  primary: { agentId: string; modelId: string } | null;
  fallbacks: Array<{ agentId: string; modelId: string }>;
  allowedProviders: string[];
  allowedAgents: string[];
  effort: string | null;
  maxOutputTokens: number | null;
  providerRetries: number | null;
  timeoutSeconds: number | null;
  budgetMicroUsd: number | null;
  promptVersion: number | null;
  maxFallbacks: number;
  maxRetries: number;
}
interface RoutingView {
  operations: Array<{ id: string; label: string }>;
  routes: { chat: Route; playground: Route };
  breaker: { failureThreshold: number; cooldownSeconds: number };
  capabilities: Record<string, { efforts: string[]; maxOutputTokens: boolean; providerRetries: boolean }>;
  pairs: Array<{ agentId: string; modelId: string; providerId: string; enabled: boolean; configured: boolean }>;
  availability: Array<{ key: string; state: string; failures: number; retryAt: string | null }>;
  bounds: { maxTurnSeconds: number; outputTokens: { min: number; max: number }; maxFallbacks: number; maxRetries: number };
}
interface Attempt {
  agentId: string;
  modelId: string;
  result: string;
  reason: string | null;
  providerStatus?: number;
}
interface Usage {
  errorCode: string | null;
  id: string;
  status: string;
  agentId: string;
  modelId: string;
  requestedAgentId: string | null;
  requestedModelId: string | null;
  chargedMicroUsd: number | null;
  runtime: {
    operation: string;
    profileId: string | null;
    effort: string | null;
    maxOutputTokens: number | null;
    providerRetries: number | null;
    timeoutSeconds: number;
    promptVersion: number | null;
    skillsOutcome: string;
    attempts: Attempt[];
  } | null;
}
interface Routed {
  agentId: string;
  providerId: string;
  modelId: string;
}
interface Preview {
  requested: { agentId: string; modelId: string };
  effective: { agentId: string; modelId: string } | null;
  settings: { effort: string | null; maxOutputTokens: number | null; providerRetries: number | null; timeoutSeconds: number; promptVersion: number | null };
  attempts: Attempt[];
}

describe('model routing and fallback', () => {
  const config = testConfig();
  const reservation = config.turns.reservationMicroUsd;
  let api: TestApi;
  let runner: ScriptedRunner;
  let admin: TestUser;
  let user: TestUser;
  let other: TestUser;
  let defaults: RoutingView;

  const routing = (): Promise<RoutingView> => admin.json('GET', '/admin/routing');
  const setRoute = (operation: 'chat' | 'playground', changes: Partial<Route>): Promise<RoutingView> =>
    admin.json('PUT', `/admin/routing/routes/${operation}`, { ...defaults.routes[operation], ...changes });
  const refusal = async (response: Response): Promise<[number, string]> => [response.status, ((await response.json()) as { code: string }).code];
  const usage = async (who: TestUser, chatId: string): Promise<Usage[]> => who.json('GET', `/chats/${chatId}/turns`);
  const lastUsage = async (who: TestUser, chatId: string): Promise<Usage> => {
    const last = (await usage(who, chatId)).at(-1);
    if (last === undefined) throw new Error('The chat has no turn.');
    return last;
  };
  /** Sends a message, reads the stream to its end and returns the text and the recorded turn. */
  const run = async (who: TestUser, chatId: string, text: string): Promise<{ text: string; types: string[]; chunks: unknown[]; turn: Usage }> => {
    const response = await who.send(chatId, text);
    if (response.status !== 200) throw new Error(`The turn was refused: ${response.status} ${await response.text()}`);
    const chunks = await readStream(response);
    await until(async () => (await lastUsage(who, chatId)).status !== 'running');
    return { text: textOf(chunks), types: chunks.map((chunk) => chunk.type), chunks, turn: await lastUsage(who, chatId) };
  };
  const abandoned = async (turnId: string): Promise<number> =>
    Number((await api.database.query<{ abandoned: string }>('select abandoned_microusd as abandoned from turns where id = $1', [turnId])).rows[0]?.abandoned);
  const routedAudits = async (turnId: string): Promise<Array<{ requested: Routed; effective: Routed }>> =>
    (await api.database.query<{ detail: { requested: Routed; effective: Routed } }>(
      `select detail from audit_log where action = 'turn_routed' and target = $1 order by id`,
      [turnId],
    )).rows.map((row) => row.detail);
  const setEnabled = (modelId: string, enabled: boolean): Promise<unknown> =>
    admin.json('PUT', '/admin/access', { agentId: 'claude-code', modelId, enabled });
  const spent = async (where: string): Promise<number> =>
    Number((await api.database.query<{ spent: string }>(
      `select coalesce(sum(coalesce(charged_microusd, reserved_microusd) + abandoned_microusd), 0) as spent from turns where ${where}`,
    )).rows[0]?.spent);

  beforeAll(async () => {
    await resetTestData(config);
    runner = new ScriptedRunner();
    api = await startApi(config, runner);
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const signedIn = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
    if (signedIn === undefined) throw new Error('The administrator could not sign in.');
    admin = signedIn;
    user = await TestUser.signIn(api.url);
    other = await TestUser.signIn(api.url);
    defaults = await routing();
  });

  // Every test starts from the defaults: both operations on, no fallback, every breaker closed.
  beforeEach(async () => {
    await api.database.query(`delete from settings where key = 'routing'`);
    const availability = api.app.get(Availability);
    availability.now = () => Date.now();
    for (const { key } of defaults.availability) availability.reset(key);
    await setEnabled(SONNET, true);
    await setEnabled(HAIKU, true);
    runner.runs.length = 0;
  });

  afterEach(() => {
    runner.release();
  });

  afterAll(async () => {
    await api.close();
  });

  it('is for administrators only', async () => {
    const routes: ReadonlyArray<[string, string, unknown?]> = [
      ['GET', '/admin/routing'],
      ['PUT', '/admin/routing/routes/chat', defaults.routes.chat],
      ['PUT', '/admin/routing/breaker', defaults.breaker],
      ['POST', '/admin/routing/availability/reset', { key: `anthropic/${SONNET}` }],
      ['POST', '/admin/routing/preview', { operation: 'chat', ...CLAUDE_SONNET }],
    ];
    const anonymous = new TestUser(api.url);
    for (const [method, path, body] of routes) {
      expect([path, (await user.request(method, path, body)).status]).toEqual([path, 403]);
      expect([path, (await anonymous.request(method, path, body)).status]).toEqual([path, 401]);
      expect([path, (await admin.request(method, path, body)).ok]).toEqual([path, true]);
    }
  });

  it('starts with no fallback and reports what each agent can pass on', () => {
    expect(defaults.operations.map((operation) => operation.id)).toEqual(['chat', 'playground']);
    for (const route of Object.values(defaults.routes)) {
      expect(route).toMatchObject({ enabled: true, primary: null, fallbacks: [], effort: null, maxOutputTokens: null, providerRetries: null });
    }
    expect(defaults.capabilities['claude-code']).toMatchObject({ maxOutputTokens: true, providerRetries: true });
    expect(defaults.capabilities['opencode']).toMatchObject({ maxOutputTokens: false, providerRetries: false });
    // Only Anthropic has a credential in this test's configuration.
    expect(new Set(defaults.pairs.filter((pair) => pair.configured).map((pair) => pair.providerId))).toEqual(new Set(['anthropic']));
    expect(defaults.pairs.some((pair) => pair.providerId === 'openai' && !pair.configured)).toBe(true);
    expect(defaults.availability.every((entry) => entry.state === 'closed')).toBe(true);
    expect(defaults.bounds.maxTurnSeconds).toBe(600);
  });

  it('refuses a route it could not honour, and records the ones it accepts', async () => {
    const put = (changes: Record<string, unknown>, operation = 'chat'): Promise<Response> =>
      admin.request('PUT', `/admin/routing/routes/${operation}`, { ...defaults.routes.chat, ...changes });
    // OpenCode cannot limit the answer or its own repeats: refused, not dropped.
    expect(await refusal(await put({ maxOutputTokens: 4096 }))).toEqual([422, 'unsupported_parameter']);
    expect(await refusal(await put({ providerRetries: 0 }))).toEqual([422, 'unsupported_parameter']);
    expect(await refusal(await put({ effort: 'extreme' }))).toEqual([422, 'unsupported_parameter']);
    expect(await refusal(await put({ timeoutSeconds: 601 }))).toEqual([422, 'outside_host_limits']);
    expect(await refusal(await put({ fallbacks: [CLAUDE_HAIKU], allowedProviders: ['openai'] }))).toEqual([422, 'not_allowed_by_route']);
    expect(await refusal(await put({ fallbacks: [{ agentId: 'claude-code', modelId: 'gpt-5.6-sol' }] }))).toEqual([422, 'unsupported_selection']);
    expect((await put({ promptVersion: 987_654 })).ok).toBe(false);
    expect(await refusal(await put({ maxRetries: 3 }))).toEqual([400, 'invalid_input']);
    expect(await refusal(await put({ maxFallbacks: 4 }))).toEqual([400, 'invalid_input']);
    expect(await refusal(await put({ allowedAgents: [] }))).toEqual([400, 'invalid_input']);
    expect(await refusal(await put({ maxOutputTokens: 64 }))).toEqual([400, 'invalid_input']);
    expect(await refusal(await put({}, 'summaries'))).toEqual([404, 'operation_not_found']);
    expect((await routing()).routes.chat).toEqual(defaults.routes.chat);

    const saved = await setRoute('chat', { allowedAgents: ['claude-code'], maxOutputTokens: 4096, providerRetries: 0, effort: 'high', fallbacks: [CLAUDE_HAIKU] });
    expect(saved.routes.chat).toMatchObject({ maxOutputTokens: 4096, providerRetries: 0, effort: 'high', fallbacks: [CLAUDE_HAIKU] });
    expect(saved.routes.playground).toEqual(defaults.routes.playground);
    const audit = await api.database.query<{ target: string }>(`select target from audit_log where action = 'route_changed' order by id desc limit 1`);
    expect(audit.rows[0]?.target).toBe('chat');
  });

  it("passes the route's effort and limits to the agent and records them with the turn", async () => {
    await setRoute('chat', { allowedAgents: ['claude-code'], effort: 'high', maxOutputTokens: 4096, providerRetries: 0, timeoutSeconds: 120 });
    const chat = await user.createChat();
    const { turn } = await run(user, chat.id, 'hello');
    expect(runner.runs.at(-1)?.runtime).toEqual({ effort: 'high', maxOutputTokens: 4096, providerRetries: 0, skills: [] });
    expect(turn.runtime).toMatchObject({
      operation: 'chat',
      profileId: null,
      effort: 'high',
      maxOutputTokens: 4096,
      providerRetries: 0,
      timeoutSeconds: 120,
      skillsOutcome: 'none',
      attempts: [{ agentId: 'claude-code', modelId: SONNET, result: 'used', reason: null }],
    });
    expect(turn.requestedModelId).toBeNull();
    // What is recorded names settings only: no credential and nothing of the message.
    const stored = await api.database.query<{ runtime: string }>('select runtime::text as runtime from turns where id = $1', [turn.id]);
    expect(stored.rows[0]?.runtime).not.toContain(config.providers.anthropic.apiKey);
    expect(stored.rows[0]?.runtime).not.toContain('hello');

    // The playground is another operation with its own route: nothing of the chat route applies.
    const playground = await admin.json<{ id: string }>('POST', '/admin/playground', CLAUDE_SONNET);
    await run(admin, playground.id, 'try');
    expect(runner.runs.at(-1)?.runtime).toEqual({ effort: undefined, maxOutputTokens: undefined, providerRetries: undefined, skills: [] });
    expect((await lastUsage(admin, playground.id)).runtime).toMatchObject({ operation: 'playground', effort: null, timeoutSeconds: 600 });
  });

  it("runs a chat started from a profile with the profile's effort, and refuses settings a profile's agent cannot pass on", async () => {
    const profile = (id: string, body: Record<string, unknown>): Promise<Response> => admin.request('PUT', `/admin/profiles/${id}`, body);
    expect(await refusal(await profile('economy', { agentId: 'opencode', modelId: SONNET, maxOutputTokens: 2048 }))).toEqual([422, 'unsupported_parameter']);
    expect(await refusal(await profile('economy', { ...CLAUDE_HAIKU, effort: 'extreme' }))).toEqual([422, 'unsupported_parameter']);
    expect((await profile('fast', { ...CLAUDE_HAIKU, effort: 'low', maxOutputTokens: 2048 })).ok).toBe(true);
    expect((await user.json<Array<{ id: string; effort: string | null }>>('GET', '/agents/profiles')).find((each) => each.id === 'fast')?.effort).toBe('low');

    await setRoute('chat', { effort: 'high' });
    // A profile names one pair and cannot be attached to another.
    expect(await refusal(await user.request('POST', '/chats', { ...CLAUDE_SONNET, profileId: 'fast' }))).toEqual([422, 'profile_mismatch']);
    const fromProfile = await user.json<{ id: string; profileId: string | null }>('POST', '/chats', { ...CLAUDE_HAIKU, profileId: 'fast' });
    expect(fromProfile.profileId).toBe('fast');
    const { turn } = await run(user, fromProfile.id, 'hello');
    expect(runner.runs.at(-1)?.runtime).toMatchObject({ effort: 'low', maxOutputTokens: 2048 });
    expect(turn.runtime).toMatchObject({ profileId: 'fast', effort: 'low', maxOutputTokens: 2048 });

    // The same pair chosen by hand gets the route's settings.
    const byHand = await user.createChat('claude-code', HAIKU);
    await run(user, byHand.id, 'hello');
    expect(runner.runs.at(-1)?.runtime).toMatchObject({ effort: 'high', maxOutputTokens: undefined });

    // Once the profile names another pair it no longer speaks for this chat.
    expect((await profile('fast', { ...CLAUDE_SONNET, effort: 'medium' })).ok).toBe(true);
    await run(user, fromProfile.id, 'again');
    expect(runner.runs.at(-1)?.runtime).toMatchObject({ effort: 'high', maxOutputTokens: undefined });
  });

  it('refuses the turn when a stored setting cannot reach the agent, and never drops the setting', async () => {
    const chat = await user.createChat('opencode', SONNET);
    // Written past the checks, as an older version or a hand edit could have left it.
    const broken = { routes: { ...defaults.routes, chat: { ...defaults.routes.chat, maxOutputTokens: 4096 } }, breaker: defaults.breaker };
    await api.database.query(
      `insert into settings (key, value) values ('routing', $1::jsonb) on conflict (key) do update set value = excluded.value`,
      [JSON.stringify(broken)],
    );
    expect(await refusal(await user.send(chat.id, 'hello'))).toEqual([409, 'unsupported_parameter']);
    expect(runner.runs).toHaveLength(0);
    const preview = await admin.json<Preview>('POST', '/admin/routing/preview', { operation: 'chat', agentId: 'opencode', modelId: SONNET });
    expect(preview).toMatchObject({ effective: null, attempts: [{ modelId: SONNET, result: 'skipped', reason: 'unsupported_parameter' }] });
  });

  it('limits what a user may choose to the agents and providers the chat operation allows', async () => {
    const earlier = await user.createChat('opencode', SONNET);
    await setRoute('chat', { allowedAgents: ['claude-code'], primary: CLAUDE_HAIKU });
    const offered = await user.json<Array<{ id: string; models: unknown[] }>>('GET', '/agents');
    expect(offered.map((agent) => [agent.id, agent.models.length])).toEqual([['claude-code', 2], ['opencode', 0], ['codex', 0]]);
    expect(await user.json('GET', '/agents/default')).toEqual({ primary: CLAUDE_HAIKU });
    expect(await refusal(await user.request('POST', '/chats', { agentId: 'opencode', modelId: SONNET }))).toEqual([422, 'unsupported_selection']);
    // The playground has its own route and still allows it.
    expect((await admin.request('POST', '/admin/playground', { agentId: 'opencode', modelId: SONNET })).ok).toBe(true);
    // A chat made before the change keeps its pair, and gets no turn on it.
    expect(await refusal(await user.send(earlier.id, 'hello'))).toEqual([409, 'selection_unavailable']);
    // A first choice that has been switched off is not offered as one.
    await setEnabled(HAIKU, false);
    expect(await user.json('GET', '/agents/default')).toEqual({ primary: null });
  });

  it('switches an operation off without touching the other', async () => {
    const chat = await user.createChat();
    await setRoute('chat', { enabled: false });
    expect(await refusal(await user.send(chat.id, 'hello'))).toEqual([503, 'operation_disabled']);
    expect(runner.runs).toHaveLength(0);
    const playground = await admin.json<{ id: string }>('POST', '/admin/playground', CLAUDE_SONNET);
    expect((await run(admin, playground.id, 'try')).turn.status).toBe('completed');
  });

  it('falls back before anything is sent when the requested model is switched off, and says so', async () => {
    const chat = await user.createChat();
    await setEnabled(SONNET, false);
    // Without a fallback chain the turn is refused, as before.
    expect(await refusal(await user.send(chat.id, 'hello'))).toEqual([409, 'selection_unavailable']);

    await setRoute('chat', { fallbacks: [CLAUDE_HAIKU] });
    const turnsBefore = (await api.database.query('select 1 from turns')).rowCount ?? 0;
    const preview = await admin.json<Preview>('POST', '/admin/routing/preview', { operation: 'chat', ...CLAUDE_SONNET });
    expect(preview.effective).toEqual(CLAUDE_HAIKU);
    // The preview started nothing.
    expect((await api.database.query('select 1 from turns')).rowCount).toBe(turnsBefore);
    expect(runner.runs).toHaveLength(0);

    const { text, turn } = await run(user, chat.id, 'hello');
    expect(text).toBe('turn 1: hello');
    expect(runner.runs).toHaveLength(1);
    expect(runner.runs[0]?.selection.model.id).toBe(HAIKU);
    expect([turn.status, turn.modelId, turn.requestedModelId]).toEqual(['completed', HAIKU, SONNET]);
    expect(turn.runtime?.attempts).toEqual([
      { agentId: 'claude-code', modelId: SONNET, result: 'skipped', reason: 'disabled' },
      { agentId: 'claude-code', modelId: HAIKU, result: 'used', reason: null },
    ]);
    expect(await routedAudits(turn.id)).toEqual([expect.objectContaining({ requested: routed('claude-code', SONNET), effective: routed('claude-code', HAIKU) })]);
    expect(await abandoned(turn.id)).toBe(0);
    // The chat still names the model its user chose.
    expect((await user.json<{ chat: { modelId: string } }>('GET', `/chats/${chat.id}`)).chat.modelId).toBe(SONNET);

    // A fallback that is switched off itself is never used to get around that.
    await setEnabled(HAIKU, false);
    expect(await refusal(await user.send(chat.id, 'again'))).toEqual([409, 'selection_unavailable']);
    expect(runner.runs).toHaveLength(1);
  });

  it('crosses to another agent when the chain says so: files moved, conversation handed over, message sent once', async () => {
    await setRoute('chat', { fallbacks: [{ agentId: 'opencode', modelId: 'gpt-5.4-mini' }, { agentId: 'opencode', modelId: HAIKU }], maxFallbacks: 3 });
    const chat = await user.createChat();
    expect((await run(user, chat.id, 'first')).text).toBe('turn 1: first');
    const home = runner.runs[0]?.sandboxId;
    expect(home).toBeUndefined();
    runner.runs.length = 0;
    runner.moves.length = 0;
    runner.transcripts.length = 0;

    const { text, types, turn } = await run(user, chat.id, `down:${SONNET}`);
    expect(runner.runs.map((each) => [each.selection.agent.id, each.selection.model.id, each.relocate])).toEqual([
      ['claude-code', SONNET, false],
      ['opencode', HAIKU, true],
    ]);
    // The other agent starts its own session: nothing of Claude Code's is carried over.
    expect(runner.runs[1]?.agentSession).toBeUndefined();
    expect(text).toBe(`turn 1: down:${SONNET}`);
    expect(types).toEqual(['start', 'text-start', 'text-delta', 'text-end', 'finish']);
    // The workspace went to a new sandbox, and the one it left was removed.
    expect(runner.moves).toEqual([{ from: runner.runs[0]?.sandboxId, to: expect.any(String) as string, providerId: 'anthropic' }]);
    expect(runner.destroyed).toContain(runner.moves[0]?.from);
    // The new session is told what was said before, and is given this message once, as its prompt.
    expect(runner.transcripts[0]).toBeUndefined();
    expect(runner.transcripts[1]).toContain('[User]\nfirst');
    expect(runner.transcripts[1]).toContain('[Assistant]\nturn 1: first');
    expect(runner.transcripts[1]).not.toContain('down:');
    expect([turn.status, turn.agentId, turn.modelId, turn.requestedAgentId, turn.requestedModelId]).toEqual(['completed', 'opencode', HAIKU, 'claude-code', SONNET]);
    // OpenAI has no credential here, so its link of the chain is passed over and named.
    expect(turn.runtime?.attempts).toEqual([
      { agentId: 'claude-code', modelId: SONNET, result: 'failed', reason: 'provider_unavailable', providerStatus: 503 },
      { agentId: 'opencode', modelId: 'gpt-5.4-mini', result: 'skipped', reason: 'not_configured' },
      { agentId: 'opencode', modelId: HAIKU, result: 'used', reason: null },
    ]);
    expect(await routedAudits(turn.id)).toEqual([expect.objectContaining({ requested: routed('claude-code', SONNET), effective: routed('opencode', HAIKU) })]);
    const stored = await user.json<{ chat: { agentId: string; modelId: string }; messages: Array<{ role: string; parts: Array<{ type: string; text?: string }> }> }>('GET', `/chats/${chat.id}`);
    expect(stored.messages.filter((message) => message.role === 'user' && message.parts.some((part) => part.text === `down:${SONNET}`))).toHaveLength(1);
    // The chat still names what its user chose, and the next turn goes back to it with the conversation.
    expect(stored.chat).toMatchObject({ agentId: 'claude-code', modelId: SONNET });
    runner.runs.length = 0;
    runner.transcripts.length = 0;
    const back = await run(user, chat.id, 'third');
    expect(runner.runs.map((each) => [each.selection.agent.id, each.relocate, each.agentSession])).toEqual([['claude-code', true, undefined]]);
    expect(runner.transcripts[0]).toContain(`turn 1: down:${SONNET}`);
    expect(back.turn.requestedModelId).toBeNull();

    // A requested provider without a credential gets no turn at all.
    const openai = await user.createChat('opencode', 'gpt-5.6-sol');
    await setRoute('chat', {});
    expect(await refusal(await user.send(openai.id, 'hello'))).toEqual([409, 'provider_not_configured']);
  });

  it('does not move on, and asks the user to continue, unless every piece of evidence says the failed attempt did nothing', async () => {
    await admin.json('PUT', '/admin/routing/breaker', { failureThreshold: 10, cooldownSeconds: 60 });
    await setRoute('chat', { fallbacks: [CLAUDE_HAIKU], maxRetries: 1 });
    const chat = await user.createChat();
    // dirty: the workspace differs. unsure: nothing was compared or watched. spoke: a quiet
    // stream towards the browser and the same files, but the agent's own events show a model answered.
    for (const script of ['dirty', 'unsure', 'spoke']) {
      runner.runs.length = 0;
      const { turn, types, chunks } = await run(user, chat.id, `${script}:${SONNET}`);
      expect(runner.runs).toHaveLength(1);
      expect([turn.status, turn.modelId, turn.requestedModelId, turn.errorCode]).toEqual(['failed', SONNET, null, 'continuation_required']);
      expect(types).toEqual(['start', 'error']);
      expect(JSON.stringify(chunks)).toContain('Nothing was run again');
      expect(turn.runtime?.attempts).toEqual([{ agentId: 'claude-code', modelId: SONNET, result: 'failed', reason: 'provider_unavailable', providerStatus: 503 }]);
    }
    // With all of it, and nowhere else to go, the user is told that nothing was changed.
    await setRoute('chat', {});
    runner.runs.length = 0;
    const proven = await run(user, chat.id, `down:${SONNET}`);
    expect([runner.runs.length, proven.turn.status, proven.turn.errorCode]).toEqual([1, 'failed', 'provider_unavailable']);
    expect(runner.runs[0]?.verifyUnchanged).toBe(true);
  });

  it('moves to the fallback when the provider answers with an outage before anything was produced', async () => {
    await setRoute('chat', { fallbacks: [CLAUDE_HAIKU] });
    const chat = await user.createChat();
    const { text, types, turn } = await run(user, chat.id, `down:${SONNET}`);
    expect(runner.runs.map((each) => each.selection.model.id)).toEqual([SONNET, HAIKU]);
    expect(text).toBe(`turn 1: down:${SONNET}`);
    // One message from start to finish: the browser sees a single reply.
    expect(types).toEqual(['start', 'text-start', 'text-delta', 'text-end', 'finish']);
    expect([turn.status, turn.modelId, turn.requestedModelId]).toEqual(['completed', HAIKU, SONNET]);
    expect(turn.runtime?.attempts).toEqual([
      { agentId: 'claude-code', modelId: SONNET, result: 'failed', reason: 'provider_unavailable', providerStatus: 503 },
      { agentId: 'claude-code', modelId: HAIKU, result: 'used', reason: null },
    ]);
    // The attempt that was given up keeps its reservation as a charge of its own.
    expect(await abandoned(turn.id)).toBe(reservation);
    expect(await spent(`id = '${turn.id}'`)).toBe((turn.chargedMicroUsd ?? 0) + reservation);
    expect(await routedAudits(turn.id)).toEqual([expect.objectContaining({ requested: routed('claude-code', SONNET), effective: routed('claude-code', HAIKU) })]);

    // Without a chain the same outage ends the turn, with nothing run twice.
    await setRoute('chat', {});
    runner.runs.length = 0;
    const alone = await run(user, chat.id, `down:${SONNET}`);
    expect(runner.runs).toHaveLength(1);
    expect([alone.turn.status, alone.turn.modelId, alone.turn.requestedModelId]).toEqual(['failed', SONNET, null]);
    expect(alone.types).toEqual(['start', 'error']);
    expect(alone.turn.runtime?.attempts).toEqual([{ agentId: 'claude-code', modelId: SONNET, result: 'failed', reason: 'provider_unavailable', providerStatus: 503 }]);
  });

  it('never runs a turn again after it produced output, was stopped, or failed for an unknown reason', async () => {
    await admin.json('PUT', '/admin/routing/breaker', { failureThreshold: 10, cooldownSeconds: 60 });
    await setRoute('chat', { fallbacks: [CLAUDE_HAIKU], maxRetries: 2 });
    const chat = await user.createChat();

    // An outage after the first word: the partial reply is kept and nothing is replayed.
    const partial = await run(user, chat.id, 'downafter');
    expect(runner.runs).toHaveLength(1);
    expect([partial.turn.status, partial.text, partial.turn.errorCode]).toEqual(['failed', 'partial ', 'continuation_required']);
    expect(await abandoned(partial.turn.id)).toBe(0);
    const stored = await user.json<{ messages: Array<{ role: string; parts: Array<{ type: string; text?: string }> }> }>('GET', `/chats/${chat.id}`);
    expect(stored.messages.at(-1)?.parts.find((part) => part.type === 'text')?.text).toBe('partial ');

    // A failure whose cause is not known says nothing about the provider.
    runner.runs.length = 0;
    const crashed = await run(user, chat.id, 'crash');
    expect(runner.runs).toHaveLength(1);
    expect(crashed.turn.status).toBe('failed');
    expect(crashed.turn.runtime?.attempts).toEqual([{ agentId: 'claude-code', modelId: SONNET, result: 'used', reason: null }]);

    // A request the provider refused is not an outage: it is not sent to another model.
    runner.runs.length = 0;
    const rejected = await run(user, chat.id, 'rejected');
    expect(runner.runs).toHaveLength(1);
    expect(rejected.turn.status).toBe('failed');

    // A stop ends the turn where it is.
    runner.runs.length = 0;
    const response = await user.send(chat.id, 'hold');
    await until(() => runner.holding > 0);
    const running = await lastUsage(user, chat.id);
    expect((await user.request('POST', `/chats/${chat.id}/turns/${running.id}/stop`)).ok).toBe(true);
    await readStream(response);
    await until(async () => (await lastUsage(user, chat.id)).status !== 'running');
    expect((await lastUsage(user, chat.id)).status).toBe('cancelled');
    expect(runner.runs).toHaveLength(1);
    // Only the outage counted against the model's availability.
    expect((await routing()).availability.find((entry) => entry.key === `anthropic/${SONNET}`)).toMatchObject({ state: 'closed', failures: 1 });
  });

  it('tries the same model again only as often as the route says', async () => {
    await admin.json('PUT', '/admin/routing/breaker', { failureThreshold: 10, cooldownSeconds: 60 });
    const availability = api.app.get(Availability);
    const chat = await user.createChat();
    // No retry by default.
    const once = await run(user, chat.id, 'flaky:1:first');
    expect([runner.runs.length, once.turn.status]).toEqual([1, 'failed']);

    await setRoute('chat', { maxRetries: 1 });
    runner.runs.length = 0;
    const retried = await run(user, chat.id, 'flaky:1:second');
    expect(runner.runs.map((each) => each.selection.model.id)).toEqual([SONNET, SONNET]);
    expect([retried.turn.status, retried.turn.requestedModelId]).toEqual(['completed', null]);
    expect(retried.turn.runtime?.attempts).toEqual([
      { agentId: 'claude-code', modelId: SONNET, result: 'failed', reason: 'provider_unavailable', providerStatus: 503 },
      { agentId: 'claude-code', modelId: SONNET, result: 'used', reason: null },
    ]);
    expect(await abandoned(retried.turn.id)).toBe(reservation);

    await setRoute('chat', { maxRetries: 2 });
    runner.runs.length = 0;
    const exhausted = await run(user, chat.id, 'flaky:9:third');
    expect(runner.runs).toHaveLength(3);
    expect(exhausted.turn.status).toBe('failed');
    expect(await abandoned(exhausted.turn.id)).toBe(2 * reservation);
    expect(exhausted.turn.runtime?.attempts.map((attempt) => attempt.result)).toEqual(['failed', 'failed', 'failed']);

    // Retries and fallbacks together stay within both limits: two tries of each of two models.
    for (const { key } of defaults.availability) availability.reset(key);
    await setRoute('chat', { maxRetries: 1, maxFallbacks: 1, fallbacks: [CLAUDE_HAIKU] });
    runner.runs.length = 0;
    const bounded = await run(user, chat.id, 'flaky:9:fourth');
    expect(runner.runs.map((each) => each.selection.model.id)).toEqual([SONNET, SONNET, HAIKU, HAIKU]);
    expect(bounded.turn.status).toBe('failed');
    expect(await abandoned(bounded.turn.id)).toBe(3 * reservation);
  });

  it('holds a reservation for every attempt and makes none the limits have no room for', async () => {
    await admin.json('PUT', '/admin/routing/breaker', { failureThreshold: 10, cooldownSeconds: 60 });
    await setRoute('chat', { fallbacks: [CLAUDE_HAIKU] });
    const chat = await user.createChat();
    const limits = (await admin.json<{ limits: { spendLimitMicroUsd: { anthropic: number; openai: number } } }>('GET', '/admin/limits')).limits;
    const anthropic = `provider_id = 'anthropic'`;
    try {
      // Room for exactly one reservation: the turn starts, and its second attempt is not made.
      await admin.json('PUT', '/admin/limits', { ...limits, spendLimitMicroUsd: { ...limits.spendLimitMicroUsd, anthropic: (await spent(anthropic)) + reservation } });
      const single = await run(user, chat.id, `down:${SONNET}`);
      expect(runner.runs).toHaveLength(1);
      expect([single.turn.status, await abandoned(single.turn.id)]).toEqual(['failed', 0]);
      expect(await refusal(await user.send(chat.id, 'hello'))).toEqual([403, 'spend_limit_reached']);

      // Room for two: the fallback runs, and both reservations count.
      const before = await spent(anthropic);
      await admin.json('PUT', '/admin/limits', { ...limits, spendLimitMicroUsd: { ...limits.spendLimitMicroUsd, anthropic: before + 2 * reservation } });
      runner.runs.length = 0;
      const both = await run(user, chat.id, `down:${SONNET}`);
      expect(runner.runs).toHaveLength(2);
      expect(both.turn.status).toBe('completed');
      expect((await spent(anthropic)) - before).toBe(2 * reservation);
      expect(await refusal(await user.send(chat.id, 'hello'))).toEqual([403, 'spend_limit_reached']);
    } finally {
      await admin.json('PUT', '/admin/limits', limits);
    }

    // An operation's own budget counts that operation only, and bounds a second attempt too.
    await setRoute('chat', { fallbacks: [CLAUDE_HAIKU], budgetMicroUsd: (await spent(`operation = 'chat'`)) + reservation });
    runner.runs.length = 0;
    const overBudget = await run(user, chat.id, `down:${SONNET}`);
    expect(runner.runs).toHaveLength(1);
    expect([overBudget.turn.status, await abandoned(overBudget.turn.id)]).toEqual(['failed', 0]);
    await setRoute('chat', { budgetMicroUsd: (await spent(`operation = 'chat'`)) + reservation });
    expect((await run(user, chat.id, 'within budget')).turn.status).toBe('completed');
    expect(await refusal(await user.send(chat.id, 'over budget'))).toEqual([403, 'operation_budget_reached']);
    const playground = await admin.json<{ id: string }>('POST', '/admin/playground', CLAUDE_SONNET);
    expect((await run(admin, playground.id, 'try')).turn.status).toBe('completed');
  });

  it('sets a model aside after repeated outages, tries it once after the cooldown, and takes it back when it answers', async () => {
    await admin.json('PUT', '/admin/routing/breaker', { failureThreshold: 2, cooldownSeconds: 30 });
    const key = `anthropic/${SONNET}`;
    const state = async (): Promise<string | undefined> => (await routing()).availability.find((entry) => entry.key === key)?.state;
    const chat = await user.createChat();
    await run(user, chat.id, `down:${SONNET}`);
    expect(await state()).toBe('closed');
    await run(user, chat.id, `down:${SONNET}`);
    expect(await state()).toBe('open');

    // While it is set aside nothing is sent to it, and nothing is recorded or charged.
    runner.runs.length = 0;
    const turnsBefore = (await usage(user, chat.id)).length;
    expect(await refusal(await user.send(chat.id, 'hello'))).toEqual([503, 'model_unavailable']);
    expect(runner.runs).toHaveLength(0);
    expect(await usage(user, chat.id)).toHaveLength(turnsBefore);
    // Another model of the same provider is not affected.
    const haiku = await user.createChat('claude-code', HAIKU);
    expect((await run(user, haiku.id, 'hello')).turn.status).toBe('completed');

    // With a chain, the turn goes straight to the fallback.
    await setRoute('chat', { fallbacks: [CLAUDE_HAIKU] });
    runner.runs.length = 0;
    const routed = await run(user, chat.id, 'hello');
    expect(runner.runs.map((each) => each.selection.model.id)).toEqual([HAIKU]);
    expect(routed.turn.runtime?.attempts[0]).toEqual({ agentId: 'claude-code', modelId: SONNET, result: 'skipped', reason: 'circuit_open' });
    await setRoute('chat', {});

    // After the cooldown one turn is let through. It meets another outage: set aside again.
    const availability = api.app.get(Availability);
    availability.now = () => Date.now() + 31_000;
    expect(await state()).toBe('half_open');
    runner.runs.length = 0;
    await run(user, chat.id, `down:${SONNET}`);
    expect(runner.runs).toHaveLength(1);
    expect(await state()).toBe('open');

    // The one attempt is given back when the turn it was for never reaches an agent: here the
    // live stream cannot be opened. The model is not left refused until someone resets it.
    availability.now = () => Date.now() + 62_000;
    const events = api.app.get(TurnEvents);
    const opening = vi.spyOn(events, 'open').mockRejectedValueOnce(new Error('scripted stream failure'));
    expect(await refusal(await user.send(chat.id, 'no stream'))).toEqual([503, 'stream_unavailable']);
    opening.mockRestore();
    expect(await state()).toBe('half_open');

    // After the next cooldown the one attempt works and the model is back.
    expect((await run(user, chat.id, 'hello')).turn.status).toBe('completed');
    expect(await state()).toBe('closed');
    expect((await run(user, chat.id, 'hello again')).turn.modelId).toBe(SONNET);

    // An administrator can also take it back by hand.
    await run(user, chat.id, `down:${SONNET}`);
    await run(user, chat.id, `down:${SONNET}`);
    expect(await state()).toBe('open');
    expect((await admin.request('POST', '/admin/routing/availability/reset', { key })).status).toBe(204);
    expect(await state()).toBe('closed');
    expect(await refusal(await admin.request('POST', '/admin/routing/availability/reset', { key: 'anthropic/nothing' }))).toEqual([404, 'model_not_found']);
  });

  it("keeps one user's routing record from another", async () => {
    const chat = await user.createChat();
    await run(user, chat.id, 'hello');
    expect((await other.request('GET', `/chats/${chat.id}/turns`)).status).toBe(404);
    expect((await other.send(chat.id, 'hello')).status).toBe(404);
  });
});
