import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { CatalogView, Limits } from '@/api/admin';
import { ApiError } from '@/api/client';
import type { TurnUsage } from '@/api/types';
import { TooltipProvider } from '@/components/ui/tooltip';
import { TurnUsageLine, usageParts } from '@/features/conversation/TurnUsageLine';
import { compactDetail } from './AuditLog';
import { agentOptions, catalogPairs, limitProblems, pairFromKey, pairKey, pairLabel } from './catalog';
import { readLimitsForm } from './LimitsScreen';
import { signInFailureText } from '@/features/auth/LoginPage';
import { accountStatus, createFailureText } from './UsersScreen';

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

  it('shows the active time, first output, reported tokens and the estimate, and never the reservation', () => {
    expect(usageParts(usage)).toEqual(['Active 4.2 s', 'First output 1.3 s', 'Tokens 1,200 in, 7 out (as reported)']);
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

  it('shows nothing for what is not known, instead of zeros', () => {
    const unknown = { ...usage, inputTokens: null, outputTokens: null, usageCostMicroUsd: null, firstOutputMs: null };
    expect(usageParts(unknown)).toEqual(['Active 4.2 s']);
    expect(render(unknown)).not.toContain('est.');
    expect(render({ ...unknown, activeMs: null })).toBe('');
  });

  it('says how a turn that did not complete ended, and shows nothing while it runs', () => {
    expect(render({ ...usage, status: 'cancelled' })).toContain('Stopped');
    expect(render({ ...usage, status: 'failed' })).toContain('Failed');
    expect(render({ ...usage, status: 'running', activeMs: null })).toBe('');
  });
});
