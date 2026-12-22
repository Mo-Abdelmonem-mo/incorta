import type { UIMessage } from 'ai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MODELS, PRICING_VERSION } from '../src/agents/catalog.js';
import { Sessions } from '../src/auth/principal.js';
import { Database } from '../src/database/database.js';
import { HarnessAgentRunner } from '../src/turns/harness-agent-runner.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, textOf, until } from './support/backend.js';
import { destroyLeftoverSandboxes, NO_POOL, sandboxes } from './support/sandbox.js';
import { REPLY, ScriptedProvider, type ScriptedUsage, SLOW, STAND_INS } from './support/scripted-provider.js';

/**
 * Tokens and money from the provider's answer to the control center's totals, for each agent's
 * own way of reporting usage: Claude Code, OpenCode on both providers, and Codex. The stand-in
 * answers every model request with the same known counts, cache reads and cache writes
 * included; what must be stored is worked out here from those counts and from how each provider
 * counts, not from what the application stored.
 *
 * The reservation is set low (0.001 USD), so both sides of "charged is never less than the
 * reservation" appear: one estimate above it, the others below.
 */
const ANTHROPIC_CANARY = `canary-anthropic-${crypto.randomUUID()}`;
const OPENAI_CANARY = `canary-openai-${crypto.randomUUID()}`;
const ADMIN_EMAIL = 'usage-admin@example.test';
const ADMIN_PASSWORD = 'a synthetic test password';
const RESERVATION_MICRO_USD = 1000;
/** What the stand-in reports for each request. Chosen so that no estimate is a whole number before rounding. */
const SCRIPTED: ScriptedUsage = { input: 1003, output: 57, cacheRead: 301, cacheWrite: 211 };

interface Tokens {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}
interface Usage extends Tokens {
  id: string;
  status: string;
  agentId: string;
  modelId: string;
  usageCostMicroUsd: number | null;
  chargedMicroUsd: number | null;
}
interface Totals extends Tokens {
  turns: number;
  usageCostMicroUsd: number;
  reportedCostMicroUsd: number;
  chargedMicroUsd: number;
}
interface Overview {
  totals: Totals & { completed: number };
  byModel: Array<Totals & { agentId: string; modelId: string }>;
  providers: Array<{ id: string; limitMicroUsd: number; chargedMicroUsd: number }>;
  activeTurns: Array<{ id: string; chargedMicroUsd: number | null }>;
}
interface Case {
  agentId: string;
  modelId: string;
  providerId: 'anthropic' | 'openai';
  path: string;
  /** The estimate for one model request, worked out by hand from the price table of 2026-12-21. */
  costOfOneRequest: number;
}

/**
 * The same four numbers as each provider means them. Anthropic reports uncached input apart
 * from cache reads and writes. OpenAI's input count includes the cached tokens, and it has no
 * cache writes; the price is for the uncached part.
 */
function tokensFor(providerId: Case['providerId'], requests: number): Tokens {
  return providerId === 'anthropic'
    ? { inputTokens: SCRIPTED.input * requests, outputTokens: SCRIPTED.output * requests, cacheReadTokens: SCRIPTED.cacheRead * requests, cacheWriteTokens: SCRIPTED.cacheWrite * requests }
    : { inputTokens: (SCRIPTED.input - SCRIPTED.cacheRead) * requests, outputTokens: SCRIPTED.output * requests, cacheReadTokens: SCRIPTED.cacheRead * requests, cacheWriteTokens: 0 };
}

/** Millionths of a dollar: tokens times dollars per million tokens, rounded up to the next whole one. */
function estimate(modelId: string, tokens: Tokens): number {
  const pricing = MODELS.find((model) => model.id === modelId)?.pricing;
  if (pricing === undefined) throw new Error('No such model.');
  return Math.ceil(tokens.inputTokens * pricing.input + tokens.outputTokens * pricing.output + tokens.cacheReadTokens * pricing.cacheRead + tokens.cacheWriteTokens * pricing.cacheWrite);
}

const CASES: Case[] = [
  // 1003 x 2 + 57 x 10 + 301 x 0.1 + 211 x 2.5 = 3133.6
  { agentId: 'claude-code', modelId: 'claude-sonnet-5-5', providerId: 'anthropic', path: '/v1/messages', costOfOneRequest: 3134 },
  // 1003 x 0.5 + 57 x 2.5 + 301 x 0.05 + 211 x 0.625 = 790.925
  { agentId: 'opencode', modelId: 'claude-haiku-5-5', providerId: 'anthropic', path: '/v1/messages', costOfOneRequest: 791 },
  // 702 x 0.75 + 57 x 4.5 + 301 x 0.075 = 805.575
  { agentId: 'opencode', modelId: 'gpt-5.4-mini', providerId: 'openai', path: '/v1/responses', costOfOneRequest: 806 },
  { agentId: 'codex', modelId: 'gpt-5.4-mini', providerId: 'openai', path: '/v1/responses', costOfOneRequest: 806 },
];

describe('usage and cost, from the provider\'s counts to the totals', () => {
  const config = testConfig({
    ANTHROPIC_API_KEY: ANTHROPIC_CANARY,
    OPENAI_API_KEY: OPENAI_CANARY,
    OPENAI_SPEND_LIMIT_USD: '5',
    TURN_RESERVATION_USD: String(RESERVATION_MICRO_USD / 1_000_000),
    IDLE_SANDBOX_SECONDS: '0',
  });
  const provider = new ScriptedProvider();
  let api: TestApi;
  let admin: TestUser;
  let user: TestUser;
  const chats = new Map<Case, string>();

  const turnsOf = (chatId: string): Promise<Usage[]> => user.json<Usage[]>('GET', `/chats/${chatId}/turns`);
  const overview = (): Promise<Overview> => admin.json<Overview>('GET', '/admin/overview?days=1');
  const sum = <T,>(items: T[], pick: (item: T) => number): number => items.reduce((total, item) => total + pick(item), 0);
  const chargedTo = async (providerId: string): Promise<number> => (await overview()).providers.find((entry) => entry.id === providerId)?.chargedMicroUsd ?? 0;

  beforeAll(async () => {
    const before = new Database(config);
    await destroyLeftoverSandboxes(before);
    await before.close();
    provider.usage = SCRIPTED;
    await provider.start();
    await resetTestData(config);
    api = await startApi(config, new HarnessAgentRunner(sandboxes, config, STAND_INS, NO_POOL));
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const signedIn = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
    if (signedIn === undefined) throw new Error('The administrator could not sign in.');
    admin = signedIn;
    user = await TestUser.signIn(api.url);
    expect(config.turns.reservationMicroUsd).toBe(RESERVATION_MICRO_USD);
  });

  afterAll(async () => {
    for (const chatId of chats.values()) await user.request('DELETE', `/chats/${chatId}`);
    await api.close();
    await provider.stop();
  });

  it.each(CASES)('$agentId with $modelId: stores the tokens the provider counted, the estimate at the price table, and the charge', async (scenario) => {
    const chatId = (await user.createChat(scenario.agentId, scenario.modelId)).id;
    chats.set(scenario, chatId);
    const before = provider.requests.length;
    expect(textOf(await readStream(await user.send(chatId, 'Say hello.')))).toBe(REPLY);
    await until(async () => (await turnsOf(chatId)).at(-1)?.status === 'completed', 30_000);

    const requests = provider.requests.slice(before).filter((request) => request.path === scenario.path && request.model === scenario.modelId);
    expect(requests.length).toBeGreaterThanOrEqual(1);
    const tokens = tokensFor(scenario.providerId, requests.length);
    const cost = estimate(scenario.modelId, tokens);
    // The arithmetic above, checked against a figure worked out by hand for the usual single request.
    if (requests.length === 1) expect(cost).toBe(scenario.costOfOneRequest);
    const charged = Math.max(cost, RESERVATION_MICRO_USD);

    const [turn] = await turnsOf(chatId);
    expect({ requests: requests.length, ...turn }).toMatchObject({ requests: requests.length, status: 'completed', agentId: scenario.agentId, modelId: scenario.modelId, ...tokens, usageCostMicroUsd: cost, chargedMicroUsd: charged });
    const row = await api.database.query<{ reserved: number; pricingVersion: string; abandoned: number }>(
      'select reserved_microusd::int as reserved, pricing_version as "pricingVersion", abandoned_microusd::int as abandoned from turns where id = $1',
      [turn?.id],
    );
    expect(row.rows).toEqual([{ reserved: RESERVATION_MICRO_USD, pricingVersion: PRICING_VERSION, abandoned: 0 }]);
  });

  it('counts a running turn at its reservation, and at its charge, not both, once it has finished', async () => {
    const scenario = CASES[0];
    const chatId = scenario === undefined ? undefined : chats.get(scenario);
    if (scenario === undefined || chatId === undefined) throw new Error('The first case did not run.');
    const chargedBefore = await chargedTo('anthropic');
    const before = provider.requests.length;

    const stream = await user.send(chatId, `${SLOW} Tell me a long story.`);
    const turnId = stream.headers.get('x-turn-id') ?? '';
    const reading = readStream(stream);
    const opened = (): Promise<{ messages: UIMessage[] }> => user.json<{ messages: UIMessage[] }>('GET', `/chats/${chatId}`);
    await until(async () => JSON.stringify((await opened()).messages.at(-1)?.parts ?? []).includes('Hello'), 60_000);
    // While it runs: no charge yet, and exactly the reservation held against the provider's limit.
    const during = await overview();
    expect(during.activeTurns.find((turn) => turn.id === turnId)).toMatchObject({ chargedMicroUsd: null });
    expect((during.providers.find((entry) => entry.id === 'anthropic')?.chargedMicroUsd ?? 0) - chargedBefore).toBe(RESERVATION_MICRO_USD);

    expect((await reading).at(-1)).toEqual({ type: 'finish' });
    await until(async () => (await turnsOf(chatId)).at(-1)?.status === 'completed', 30_000);
    const requests = provider.requests.slice(before).filter((request) => request.path === scenario.path && request.model === scenario.modelId);
    const tokens = tokensFor('anthropic', requests.length);
    const cost = estimate(scenario.modelId, tokens);
    expect(cost).toBeGreaterThan(RESERVATION_MICRO_USD);
    expect((await turnsOf(chatId)).at(-1)).toMatchObject({ ...tokens, usageCostMicroUsd: cost, chargedMicroUsd: cost });
    // The reservation was given back: the limit now carries the charge alone.
    expect((await chargedTo('anthropic')) - chargedBefore).toBe(cost);
  });

  it('adds the same figures up per chat, per model, per provider and in total', async () => {
    // What each turn recorded, read as its owner reads it: the totals must be these, added up.
    const recorded: Array<Usage & { chatId: string; providerId: string }> = [];
    for (const [scenario, chatId] of chats) for (const turn of await turnsOf(chatId)) recorded.push({ ...turn, chatId, providerId: scenario.providerId });
    expect(recorded).toHaveLength(CASES.length + 1);
    const added = (turns: typeof recorded) => ({
      turns: turns.length,
      inputTokens: sum(turns, (turn) => turn.inputTokens),
      outputTokens: sum(turns, (turn) => turn.outputTokens),
      cacheReadTokens: sum(turns, (turn) => turn.cacheReadTokens),
      cacheWriteTokens: sum(turns, (turn) => turn.cacheWriteTokens),
      usageCostMicroUsd: sum(turns, (turn) => turn.usageCostMicroUsd ?? 0),
      chargedMicroUsd: sum(turns, (turn) => turn.chargedMicroUsd ?? 0),
    });
    // Cache tokens and both money figures are in play, so a total that dropped one of them would show.
    expect(added(recorded).cacheReadTokens).toBeGreaterThan(0);
    expect(added(recorded).cacheWriteTokens).toBeGreaterThan(0);
    expect(added(recorded).chargedMicroUsd).toBeGreaterThan(added(recorded).usageCostMicroUsd);

    const page = await admin.json<{ total: number; chats: Array<Totals & { chatId: string; agentId: string; modelId: string }> }>('GET', '/admin/usage/chats');
    expect(page.total).toBe(CASES.length);
    for (const [scenario, chatId] of chats) {
      const listed = page.chats.find((entry) => entry.chatId === chatId);
      expect(listed).toMatchObject({ agentId: scenario.agentId, modelId: scenario.modelId, ...added(recorded.filter((turn) => turn.chatId === chatId)) });
      // Only Claude Code states a cost of its own; it is kept apart and never used for the charge.
      if (scenario.agentId !== 'claude-code') expect(listed?.reportedCostMicroUsd).toBe(0);
    }

    const all = await overview();
    expect(all.totals).toMatchObject({ completed: recorded.length, ...added(recorded) });
    for (const providerId of ['anthropic', 'openai']) {
      const own = recorded.filter((turn) => turn.providerId === providerId);
      expect([providerId, all.providers.find((entry) => entry.id === providerId)?.chargedMicroUsd]).toEqual([providerId, added(own).chargedMicroUsd]);
    }
    for (const scenario of CASES) {
      const own = recorded.filter((turn) => turn.agentId === scenario.agentId && turn.modelId === scenario.modelId);
      expect(all.byModel.find((entry) => entry.agentId === scenario.agentId && entry.modelId === scenario.modelId)).toMatchObject(added(own));
    }
  });
});
