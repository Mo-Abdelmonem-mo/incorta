import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { CatalogView, Limits, UserAccount } from '@/api/admin';
import { ApiError } from '@/api/client';
import { describeError } from '@/api/errors';
import type { TurnUsage } from '@/api/types';
import { TooltipProvider } from '@/components/ui/tooltip';
import { TurnUsageLine, usageParts } from '@/features/conversation/TurnUsageLine';
import { compactDetail } from './AuditLog';
import { agentOptions, catalogPairs, limitProblems, pairFromKey, pairKey, pairLabel } from './catalog';
import { readLimitsForm } from './LimitsScreen';
import { signInFailureText } from '@/features/auth/LoginPage';
import {
  AccountLimit,
  accountStatus,
  createFailureText,
  readSpendLimitForm,
  SPEND_LIMIT_MEANING,
  spendLimitFailureText,
  SpendLimitInput,
  spendLimitNote,
  spendLimitNotice,
  spendLimitText,
} from './UsersScreen';

const catalog: CatalogView = {
  pricingVersion: '2026-12-20',
  providers: [
    { id: 'anthropic', label: 'Anthropic', credentialReference: 'ANTHROPIC_API_KEY', credentialPresent: true, broker: { host: 'api.anthropic.com', methods: ['POST'], paths: ['/v1/messages'] } },
    { id: 'openai', label: 'OpenAI', credentialReference: 'OPENAI_API_KEY', credentialPresent: false, broker: { host: 'api.openai.com', methods: ['POST'], paths: ['/v1/responses'] } },
  ],
  agents: [
    { id: 'claude-code', label: 'Claude Code' },
    { id: 'opencode', label: 'OpenCode' },
  ],
  models: [
    {
      id: 'claude-sonnet-5-5',
      label: 'Claude Sonnet 5.5',
      providerId: 'anthropic',
      pricing: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
      agents: [
        { agentId: 'claude-code', enabled: false },
        { agentId: 'opencode', enabled: true },
      ],
    },
    { id: 'gpt-5.4-mini', label: 'GPT-5.4 mini', providerId: 'openai', pricing: { input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: 0 }, agents: [{ agentId: 'opencode', enabled: true }] },
  ],
  profiles: {
    fast: { agentId: 'opencode', modelId: 'gpt-5.4-mini', effort: null, maxOutputTokens: null },
    balanced: { agentId: 'claude-code', modelId: 'claude-sonnet-5-5', effort: null, maxOutputTokens: null },
    quality: { agentId: 'opencode', modelId: 'claude-sonnet-5-5', effort: null, maxOutputTokens: null },
    economy: { agentId: 'opencode', modelId: 'gpt-5.4-mini', effort: null, maxOutputTokens: null },
  },
  activePromptVersion: null,
};

describe('the catalog in the control center', () => {
  it('names a combination from the catalog and falls back to the ids', () => {
    expect(pairLabel(catalog, { agentId: 'opencode', modelId: 'gpt-5.4-mini' })).toBe('OpenCode \u00b7 GPT-5.4 mini');
    expect(pairLabel(undefined, { agentId: 'a', modelId: 'm' })).toBe('a \u00b7 m');
  });

  it('round-trips a combination through its key, model ids with dots included', () => {
    const pair = { agentId: 'opencode', modelId: 'gpt-5.4-mini' };
    expect(pairFromKey(pairKey(pair))).toEqual(pair);
    for (const key of ['', 'opencode', '/model', 'agent/']) expect(pairFromKey(key)).toBeUndefined();
  });

  it('lists only the combinations the catalog defines, with whether each can be used', () => {
    expect(catalogPairs(catalog)).toEqual([
      { agentId: 'claude-code', modelId: 'claude-sonnet-5-5', enabled: false, configured: true },
      { agentId: 'opencode', modelId: 'claude-sonnet-5-5', enabled: true, configured: true },
      { agentId: 'opencode', modelId: 'gpt-5.4-mini', enabled: true, configured: false },
    ]);
  });

  it('offers the playground only what is switched on', () => {
    const options = agentOptions(catalog);
    expect(options.find((agent) => agent.id === 'claude-code')?.models).toEqual([]);
    expect(options.find((agent) => agent.id === 'opencode')?.models).toEqual([
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', provider: 'Anthropic', available: true },
      { id: 'gpt-5.4-mini', label: 'GPT-5.4 mini', provider: 'OpenAI', available: false },
    ]);
  });
});

describe('limits', () => {
  const bounds: Limits = { spendLimitMicroUsd: { anthropic: 500_000_000, openai: 0 }, reservationMicroUsd: 500_000, maxTurnSeconds: 600, maxActiveTurns: 4 };

  it('accepts the host values and anything tighter', () => {
    expect(limitProblems(bounds, bounds)).toEqual({});
    expect(
      limitProblems({ spendLimitMicroUsd: { anthropic: 1, openai: 0 }, reservationMicroUsd: 900_000, maxTurnSeconds: 60, maxActiveTurns: 1 }, bounds),
    ).toEqual({});
  });

  it('names each field that is looser than the host allows: ceilings, and the reservation as a floor', () => {
    const problems = limitProblems(
      { spendLimitMicroUsd: { anthropic: 500_000_001, openai: 1 }, reservationMicroUsd: 499_999, maxTurnSeconds: 601, maxActiveTurns: 5 },
      bounds,
    );
    expect(Object.keys(problems).sort()).toEqual(['anthropic', 'maxActiveTurns', 'maxTurnSeconds', 'openai', 'reservation']);
    expect(problems.anthropic).toContain('At most $500.00');
    expect(problems.reservation).toContain('At least $0.5000');
    expect(problems.maxTurnSeconds).toContain('600 seconds');
  });

  it('reads the form into whole micro-dollars and whole numbers', () => {
    expect(readLimitsForm({ anthropic: '25', openai: '0', reservation: '0.5', maxTurnSeconds: '600', maxActiveTurns: '4' }).limits).toEqual({
      spendLimitMicroUsd: { anthropic: 25_000_000, openai: 0 },
      reservationMicroUsd: 500_000,
      maxTurnSeconds: 600,
      maxActiveTurns: 4,
    });
  });

  it('refuses what is not an amount or a count, per field', () => {
    const read = readLimitsForm({ anthropic: 'lots', openai: '1', reservation: '-1', maxTurnSeconds: '0', maxActiveTurns: '2.5' });
    expect(read.limits).toBeUndefined();
    expect(Object.keys(read.problems ?? {}).sort()).toEqual(['anthropic', 'maxActiveTurns', 'maxTurnSeconds', 'reservation']);
  });
});

describe('audit detail', () => {
  it('is one short line of text, or a dash when there is none', () => {
    expect(compactDetail({ stopped: 2 })).toBe('{"stopped":2}');
    expect(compactDetail(null)).toBe('\u2014');
    expect(compactDetail({})).toBe('\u2014');
    expect(compactDetail('x'.repeat(500))).toHaveLength(160);
  });
});

describe('sign-in failures', () => {
  it('says the same thing for a wrong address and a wrong password, and names the rate limit', () => {
    expect(signInFailureText(new ApiError(401, 'sign_in_failed', 'x'))).toBe('The e-mail address or password is not right.');
    expect(signInFailureText(new ApiError(429, 'rate_limited', 'x'))).toBe('Too many attempts. Try again later.');
    expect(signInFailureText(new TypeError('fetch failed'))).toContain('could not be reached');
  });
});

describe('accounts', () => {
  it('names an account by whether it may sign in', () => {
    expect(accountStatus({ disabledAt: null })).toBe('Active');
    expect(accountStatus({ disabledAt: '2026-12-21T10:00:00Z' })).toBe('Disabled');
  });

  it('explains a refused creation in words about the form', () => {
    expect(createFailureText(new ApiError(409, 'email_in_use', 'x'), 'fallback')).toBe('An account with that e-mail address already exists.');
    expect(createFailureText(new ApiError(400, 'invalid_input', 'x'), 'fallback')).toContain('full e-mail address');
    expect(createFailureText(new ApiError(500, 'http_500', 'x'), 'fallback')).toBe('fallback');
  });
});

describe('the spending limit of an account', () => {
  const account = (changes: Partial<UserAccount>): UserAccount => ({
    id: 'u1',
    email: 'nora@example.test',
    role: 'user',
    createdAt: '2026-12-21T10:00:00Z',
    disabledAt: null,
    activeSessions: 0,
    lastSignInAt: null,
    chats: 0,
    turns: 0,
    chargedMicroUsd: 0,
    spendLimitMicroUsd: null,
    lastTurnAt: null,
    ...changes,
  });

  it('reads an amount in dollars, zero included', () => {
    expect(readSpendLimitForm({ userId: 'u1', amount: '1.2' })).toEqual({ limitMicroUsd: 1_200_000 });
    expect(readSpendLimitForm({ userId: 'u1', amount: ' $25 ' })).toEqual({ limitMicroUsd: 25_000_000 });
    expect(readSpendLimitForm({ userId: 'u1', amount: '0' })).toEqual({ limitMicroUsd: 0 });
  });

  it('refuses what is not an amount, never takes an empty field for "no limit", and asks for an account', () => {
    for (const amount of ['lots', '-1', '1.2345678', '1,5']) {
      expect(readSpendLimitForm({ userId: 'u1', amount })).toEqual({ problems: { amount: 'Enter an amount in US dollars, such as 25 or 0.5.' } });
    }
    const empty = readSpendLimitForm({ userId: 'u1', amount: '  ' });
    expect(empty.limitMicroUsd).toBeUndefined();
    expect(empty.problems?.amount).toContain('use Remove limit');
    expect(readSpendLimitForm({ userId: '', amount: '5' })).toEqual({ problems: { account: 'Choose an account.' } });
    expect(Object.keys(readSpendLimitForm({ userId: '', amount: '' }).problems ?? {}).sort()).toEqual(['account', 'amount']);
  });

  it('labels the field and ties its error and its note to it', () => {
    const invalid = renderToStaticMarkup(<SpendLimitInput disabled={false} error="Enter an amount in US dollars." note="How it counts." onChange={() => undefined} value="lots" />);
    const id = /<label[^>]*for="([^"]+)"[^>]*>Spending limit \(USD\)<\/label>/.exec(invalid)?.[1];
    expect(id).toBeDefined();
    expect(invalid).toContain(`id="${id}"`);
    expect(invalid).toContain('aria-invalid="true"');
    expect(invalid).toContain(`aria-describedby="${id}-error ${id}-note"`);
    expect(invalid).toMatch(new RegExp(`<p[^>]*id="${id}-error"[^>]*role="alert"[^>]*>Enter an amount in US dollars\\.</p>`));
    expect(invalid).toContain('inputMode="decimal"');

    const valid = renderToStaticMarkup(<SpendLimitInput disabled={false} error={undefined} note="How it counts." onChange={() => undefined} value="5" />);
    expect(valid).toContain('aria-invalid="false"');
    expect(valid).toMatch(/aria-describedby="[^" ]+-note"/);
    expect(valid).not.toContain('role="alert"');
  });

  it('says on the screen that the limit is the application\u2019s own accounting and not a cap at the provider', () => {
    const screen = renderToStaticMarkup(
      <AccountLimit onChanged={() => undefined} users={[account({}), account({ id: 'a1', email: 'admin@example.test', role: 'admin' })]} />,
    );
    expect(SPEND_LIMIT_MEANING).toContain('own accounting, not a cap at the provider');
    expect(SPEND_LIMIT_MEANING).toContain('Only the provider caps real charges.');
    expect(screen).toContain(SPEND_LIMIT_MEANING);
    for (const text of ['Spending limit per account', '>Account</label>', 'Spending limit (USD)', 'Save limit', 'Remove limit']) expect(screen).toContain(text);
    // Until an account is chosen the note still says how a limit counts.
    expect(screen).toContain('Counted over all time');
  });

  it('shows where the chosen account stands and how the limit counts', () => {
    expect(spendLimitText(null)).toBe('None');
    expect(spendLimitText(0)).toBe('$0.00');
    expect(spendLimitText(1_200_000)).toBe('$1.20');
    expect(spendLimitNote(account({ chargedMicroUsd: 1_000_000, spendLimitMicroUsd: 1_200_000 }))).toMatch(/^Charged so far: \$1\.00\. Limit now: \$1\.20\. Counted over all time/);
    expect(spendLimitNote(account({}))).toContain('Limit now: none.');
    for (const note of [spendLimitNote(undefined), spendLimitNote(account({}))]) {
      expect(note).toContain('goes on only when the limit is raised or removed');
      expect(note).toContain('0 lets the account start no turns');
      expect(note).toContain('A limit above the provider spending limits changes nothing');
    }
  });

  it('explains a refused change and confirms a saved one', () => {
    expect(spendLimitFailureText(new ApiError(400, 'invalid_input', 'x'), 'fallback')).toBe('Nothing was saved. Enter an amount in US dollars, such as 25 or 0.5.');
    expect(spendLimitFailureText(new ApiError(404, 'user_not_found', 'x'), 'fallback')).toContain('that account no longer exists');
    expect(spendLimitFailureText(new ApiError(500, 'http_500', 'x'), 'fallback')).toBe('Nothing was saved. fallback');
    expect(spendLimitNotice('nora@example.test', 1_200_000)).toBe('The spending limit of nora@example.test is $1.20. It applies to turns that start from now on.');
    expect(spendLimitNotice('nora@example.test', null)).toBe('nora@example.test has no spending limit of its own now. The provider limits still apply.');
  });

  it('tells the account whose turn was refused that it is limited, and not at what amount', () => {
    const text = describeError(new ApiError(403, 'account_spend_limit_reached', 'server text'));
    expect(text).toContain('reached the spending limit an administrator set for it');
    expect(text).toContain('the turn was not started');
    expect(text).not.toMatch(/\d/);
    expect(describeError(new ApiError(503, 'account_limit_unreadable', 'server text'))).toContain('cannot be read');
  });
});

describe('the usage line under an answer', () => {
  const usage: TurnUsage = {
    id: 't',
    assistantMessageId: 'm',
    status: 'completed',
    agentId: 'claude-code',
    modelId: 'claude-sonnet-5-5',
    inputTokens: 1200,
    outputTokens: 7,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    usageCostMicroUsd: 2470,
    chargedMicroUsd: 500_000,
    startedAt: '2026-12-20T10:00:00.000Z',
    finishedAt: '2026-12-20T10:00:05.000Z',
    activeMs: 4200,
    waitingMs: 800,
    firstOutputMs: 1250,
    sandboxReadyMs: 900,
    sandboxCreated: true,
    requestedModelId: null,
    runtime: null,
  };
  const render = (value: TurnUsage): string =>
    renderToStaticMarkup(
      <TooltipProvider>
        <TurnUsageLine usage={value} />
      </TooltipProvider>,
    );

  it('shows the working time, first output, reported tokens and the estimate, and never the reservation', () => {
    expect(usageParts(usage)).toEqual(['First output after 1.3s', 'Waited 800ms for your answer, not counted as work', 'Worked for 4.2s', 'Tokens as reported: input 1,200, cache read 0, cache write 0, output 7']);
    const html = render(usage);
    expect(html).toContain('est. $0.0025');
    expect(html).toContain('It is not a bill.');
    expect(html).not.toContain('0.5000');
  });

  it('says first when another model answered than the one the chat names, and with which effort and skills', () => {
    const runtime: NonNullable<TurnUsage['runtime']> = {
      operation: 'chat',
      profileId: 'fast',
      effort: 'low',
      maxOutputTokens: 2048,
      providerRetries: null,
      timeoutSeconds: 600,
      promptVersion: null,
      skills: [{ name: 'page-layout', version: 2, contentHash: 'abc', reason: 'always' }],
      skillsOutcome: 'provisioned',
      skillsRejected: [],
      attempts: [],
    };
    const routed = { ...usage, modelId: 'claude-haiku-5-5', requestedModelId: 'claude-sonnet-5-5', runtime };
    expect(usageParts(routed).slice(0, 3)).toEqual([
      'Answered by claude-code with claude-haiku-5-5 because claude-code with claude-sonnet-5-5 could not be used',
      'Effort low',
      'Skills provisioned: page-layout v2',
    ]);
    // Skills that never reached the sandbox are not claimed.
    expect(usageParts({ ...usage, runtime: { ...runtime, skillsOutcome: 'not_reached' } }).join(' ')).not.toContain('page-layout');
  });

  it('calls what is not known unknown, instead of zero', () => {
    const unknown = { ...usage, inputTokens: null, outputTokens: null, usageCostMicroUsd: null, firstOutputMs: null };
    expect(usageParts(unknown)).toEqual(['Waited 800ms for your answer, not counted as work', 'Worked for 4.2s', 'Tokens as reported: input unknown, cache read 0, cache write 0, output unknown']);
    expect(render(unknown)).not.toContain('est.');
    expect(render({ ...unknown, activeMs: null })).toContain('Working time unknown');
  });

  it('says how a turn that did not complete ended, and shows nothing while it runs', () => {
    expect(render({ ...usage, status: 'cancelled' })).toContain('Stopped');
    expect(render({ ...usage, status: 'failed' })).toContain('Failed');
    expect(render({ ...usage, status: 'running', activeMs: null })).toBe('');
  });
});
