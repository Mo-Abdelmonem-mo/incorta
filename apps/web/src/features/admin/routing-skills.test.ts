import { describe, expect, it } from 'vitest';
import type { AgentCapabilities, Route, RoutingView } from '@/api/admin';
import { keptProfileSettings } from './AgentsScreen';
import { attemptName, attemptReasonText, availabilityText, capabilityHint, FALLBACK_BEHAVIOUR, listInWords, moveFallback, readRouteForm, toRouteForm, unsupportedBy } from './RoutingScreen';
import { formatBytes, leftOutOfImport, parseKeywords, planImport, readCategories, reasonText, skillStatus } from './SkillsScreen';

const capabilities: Record<string, AgentCapabilities> = {
  'claude-code': { efforts: ['low', 'medium', 'high'], maxOutputTokens: true, providerRetries: false },
  opencode: { efforts: [], maxOutputTokens: false, providerRetries: true },
};

describe('settings an agent cannot pass on', () => {
  const nothing = { effort: null, maxOutputTokens: null, providerRetries: null };

  it('names nobody while nothing is set', () => {
    expect(unsupportedBy(capabilities, ['claude-code', 'opencode'], nothing)).toEqual({ effort: [], maxOutputTokens: [], providerRetries: [] });
  });

  it('names, per setting, the allowed agents that lack it', () => {
    expect(unsupportedBy(capabilities, ['claude-code', 'opencode'], { effort: 'high', maxOutputTokens: 4000, providerRetries: 2 })).toEqual({
      effort: ['opencode'],
      maxOutputTokens: ['opencode'],
      providerRetries: ['claude-code'],
    });
  });

  it('looks only at the agents that are allowed', () => {
    expect(unsupportedBy(capabilities, ['claude-code'], { effort: 'high', maxOutputTokens: 4000, providerRetries: null })).toEqual({
      effort: [],
      maxOutputTokens: [],
      providerRetries: [],
    });
  });

  it('refuses an effort the agent does not list, a zero that was typed, and an agent it does not know', () => {
    expect(unsupportedBy(capabilities, ['claude-code'], { ...nothing, effort: 'max' }).effort).toEqual(['claude-code']);
    expect(unsupportedBy(capabilities, ['claude-code'], { ...nothing, providerRetries: 0 }).providerRetries).toEqual(['claude-code']);
    expect(unsupportedBy(capabilities, ['gone'], { effort: 'low', maxOutputTokens: 1, providerRetries: 1 })).toEqual({
      effort: ['gone'],
      maxOutputTokens: ['gone'],
      providerRetries: ['gone'],
    });
  });
});

describe('the fallback order', () => {
  const list = ['a', 'b', 'c'];

  it('moves an entry up or down by one', () => {
    expect(moveFallback(list, 1, -1)).toEqual(['b', 'a', 'c']);
    expect(moveFallback(list, 1, 1)).toEqual(['a', 'c', 'b']);
    expect(moveFallback(list, 0, 2)).toEqual(['b', 'c', 'a']);
  });

  it('leaves the order alone at either end and for a position that does not exist', () => {
    expect(moveFallback(list, 0, -1)).toEqual(list);
    expect(moveFallback(list, 2, 1)).toEqual(list);
    expect(moveFallback(list, 5, -1)).toEqual(list);
    expect(moveFallback([], 0, 1)).toEqual([]);
  });

  it('returns a new list', () => {
    expect(moveFallback(list, 0, 1)).not.toBe(list);
    expect(moveFallback(list, 0, -1)).not.toBe(list);
    expect(list).toEqual(['a', 'b', 'c']);
  });
});

describe('routing in words', () => {
  it('says why a model was passed over', () => {
    expect(attemptReasonText('disabled')).toBe('switched off');
    expect(attemptReasonText('not_allowed')).toBe('outside what this operation allows');
    expect(attemptReasonText('not_configured')).toBe('provider not configured');
    expect(attemptReasonText('unsupported_parameter')).toBe('cannot run with these settings');
    expect(attemptReasonText('circuit_open')).toBe('set aside after outage answers');
    expect(attemptReasonText('provider_unavailable')).toBe('provider answered with an outage');
  });

  it('shows an unknown reason as it is and nothing for none', () => {
    expect(attemptReasonText('something_new')).toBe('something_new');
    expect(attemptReasonText(null)).toBe('');
  });

  it('says whether a model is being tried, with the time in the viewer\u2019s zone', () => {
    // Built from local parts, so the expectation holds in any time zone.
    const retryAt = new Date(2026, 11, 21, 9, 5, 7).toISOString();
    expect(availabilityText({ state: 'closed', retryAt: null })).toBe('Available');
    expect(availabilityText({ state: 'half_open', retryAt })).toBe('Trying one request');
    expect(availabilityText({ state: 'open', retryAt })).toBe('Not tried until 09:05:07');
    expect(availabilityText({ state: 'open', retryAt }, new Date(2026, 11, 21, 9, 5, 6))).toBe('Not tried until 09:05:07');
  });

  it('does not show a time that is missing, unreadable or past', () => {
    const retryAt = new Date(2026, 11, 21, 9, 5, 7).toISOString();
    expect(availabilityText({ state: 'open', retryAt: null })).toBe('Not tried for now');
    expect(availabilityText({ state: 'open', retryAt: 'soon' })).toBe('Not tried for now');
    expect(availabilityText({ state: 'open', retryAt }, new Date(2026, 11, 21, 9, 5, 7))).toBe('Tried again on the next request');
  });

  it('joins names the way a sentence does', () => {
    expect(listInWords([])).toBe('');
    expect(listInWords(['A'])).toBe('A');
    expect(listInWords(['A', 'B'])).toBe('A and B');
    expect(listInWords(['A', 'B', 'C'])).toBe('A, B and C');
  });
});

describe('the route form', () => {
  const view: Pick<RoutingView, 'pairs' | 'bounds'> = {
    pairs: [
      { agentId: 'claude-code', agentLabel: 'Claude Code', modelId: 'sonnet', modelLabel: 'Sonnet', providerId: 'anthropic', enabled: true, configured: true },
      { agentId: 'opencode', agentLabel: 'OpenCode', modelId: 'sonnet', modelLabel: 'Sonnet', providerId: 'anthropic', enabled: true, configured: true },
      { agentId: 'opencode', agentLabel: 'OpenCode', modelId: 'gpt', modelLabel: 'GPT', providerId: 'openai', enabled: true, configured: false },
    ],
    bounds: { maxTurnSeconds: 600, outputTokens: { min: 256, max: 64_000 }, maxFallbacks: 3, maxRetries: 2 },
  };
  const route: Route = {
    enabled: true,
    primary: { agentId: 'opencode', modelId: 'sonnet' },
    fallbacks: [{ agentId: 'claude-code', modelId: 'sonnet' }],
    allowedProviders: ['anthropic', 'openai'],
    allowedAgents: ['claude-code', 'opencode'],
    effort: 'high',
    maxOutputTokens: 4000,
    providerRetries: 0,
    timeoutSeconds: 120,
    budgetMicroUsd: 2_500_000,
    promptVersion: 3,
    maxFallbacks: 1,
    maxRetries: 0,
  };
  const empty: Route = { ...route, primary: null, fallbacks: [], effort: null, maxOutputTokens: null, providerRetries: null, timeoutSeconds: null, budgetMicroUsd: null, promptVersion: null };

  it('round-trips a route, with every optional value set and with none', () => {
    expect(readRouteForm(toRouteForm(route), view)).toEqual({ route, problems: {} });
    expect(readRouteForm(toRouteForm(empty), view)).toEqual({ route: empty, problems: {} });
    expect(toRouteForm(route).budget).toBe('2.5');
    expect(toRouteForm(empty).maxOutputTokens).toBe('');
  });

  it('needs at least one agent and one provider', () => {
    const { problems } = readRouteForm({ ...toRouteForm(empty), allowedAgents: [], allowedProviders: [] }, view);
    expect(Object.keys(problems).sort()).toEqual(['allowedAgents', 'allowedProviders']);
  });

  it('refuses a start or a fallback outside the allowed agents and providers', () => {
    const { problems } = readRouteForm({ ...toRouteForm(route), allowedAgents: ['claude-code'] }, view);
    expect(problems.primary).toContain('outside');
    expect(problems.fallbacks).toBeUndefined();
    expect(readRouteForm({ ...toRouteForm(route), allowedProviders: ['openai'] }, view).problems.fallbacks).toContain('outside');
    expect(readRouteForm({ ...toRouteForm(empty), fallbacks: [{ agentId: 'gone', modelId: 'gone' }] }, view).problems.fallbacks).toContain('outside');
  });

  it('accepts fallbacks on other agents and other providers than the start, in the order given', () => {
    const crossed = [
      { agentId: 'opencode', modelId: 'gpt' },
      { agentId: 'claude-code', modelId: 'sonnet' },
      { agentId: 'opencode', modelId: 'sonnet' },
    ];
    const read = readRouteForm({ ...toRouteForm(route), primary: 'claude-code/sonnet', fallbacks: crossed }, view);
    expect(read.problems).toEqual({});
    expect(read.route.fallbacks).toEqual(crossed);
    expect(read.route.primary).toEqual({ agentId: 'claude-code', modelId: 'sonnet' });
  });

  it('refuses more fallbacks than the server keeps', () => {
    const fallbacks = Array.from({ length: 4 }, () => ({ agentId: 'claude-code', modelId: 'sonnet' }));
    expect(readRouteForm({ ...toRouteForm(empty), fallbacks }, view).problems.fallbacks).toContain('At most 3');
  });

  it('names each number that is out of range or not a number', () => {
    const form = { ...toRouteForm(empty), maxOutputTokens: '255', providerRetries: '11', timeoutSeconds: '601', budget: 'lots', maxFallbacks: '4', maxRetries: '' };
    expect(Object.keys(readRouteForm(form, view).problems).sort()).toEqual(['budget', 'maxFallbacks', 'maxOutputTokens', 'maxRetries', 'providerRetries', 'timeoutSeconds']);
    expect(readRouteForm({ ...toRouteForm(empty), timeoutSeconds: '9' }, view).problems.timeoutSeconds).toContain('from 10 to 600');
    expect(readRouteForm({ ...toRouteForm(empty), timeoutSeconds: '1.5' }, view).problems.timeoutSeconds).toBeDefined();
  });

  it('accepts the edges of every range', () => {
    const form = { ...toRouteForm(empty), maxOutputTokens: '64000', providerRetries: '10', timeoutSeconds: '10', budget: '0', maxFallbacks: '3', maxRetries: '2' };
    const read = readRouteForm(form, view);
    expect(read.problems).toEqual({});
    expect(read.route).toMatchObject({ maxOutputTokens: 64_000, providerRetries: 10, timeoutSeconds: 10, budgetMicroUsd: 0, maxFallbacks: 3, maxRetries: 2 });
  });
});

describe('what the routing screen says about agents and fallbacks', () => {
  it('says, per agent, which settings its adapter can pass on', () => {
    expect(capabilityHint({ efforts: ['low', 'medium', 'high'], maxOutputTokens: true, providerRetries: true })).toBe('effort low, medium, high; answer size; its own retries');
    // Codex and OpenCode: effort only.
    expect(capabilityHint({ efforts: ['low', 'medium', 'high'], maxOutputTokens: false, providerRetries: false })).toBe(
      'effort low, medium, high; no answer-size setting; no setting for its own retries',
    );
    expect(capabilityHint({ efforts: [], maxOutputTokens: false, providerRetries: false })).toContain('no effort setting');
    expect(capabilityHint(undefined)).toBe('nothing is known about its settings');
  });

  it('names the agent of an attempt when the server says which, and only the model otherwise', () => {
    const pairs: RoutingView['pairs'] = [
      { agentId: 'codex', agentLabel: 'Codex', modelId: 'gpt', modelLabel: 'GPT', providerId: 'openai', enabled: true, configured: true },
      { agentId: 'opencode', agentLabel: 'OpenCode', modelId: 'gpt', modelLabel: 'GPT', providerId: 'openai', enabled: true, configured: true },
    ];
    expect(attemptName(pairs, { agentId: 'opencode', modelId: 'gpt' })).toBe('OpenCode \u00b7 GPT');
    expect(attemptName(pairs, { modelId: 'gpt' })).toBe('GPT');
    expect(attemptName(pairs, { agentId: 'gone', modelId: 'gone' })).toBe('gone \u00b7 gone');
  });

  it('states what a fallback on another agent or provider does, and no longer that it must be the same agent', () => {
    expect(FALLBACK_BEHAVIOUR).toContain('runs in a new sandbox for that provider');
    expect(FALLBACK_BEHAVIOUR).toContain('files are carried over and the conversation so far is passed as context');
    expect(FALLBACK_BEHAVIOUR).toContain('Otherwise the turn stops and you decide.');
    expect(FALLBACK_BEHAVIOUR).not.toMatch(/same agent/i);
  });
});

describe('profile settings when the agent changes', () => {
  it('keeps what the new agent can pass on and clears the rest', () => {
    const profile = { effort: 'high', maxOutputTokens: 4000 };
    expect(keptProfileSettings(profile, capabilities['claude-code'])).toEqual(profile);
    expect(keptProfileSettings(profile, capabilities.opencode)).toEqual({ effort: null, maxOutputTokens: null });
    expect(keptProfileSettings({ effort: 'max', maxOutputTokens: null }, capabilities['claude-code'])).toEqual({ effort: null, maxOutputTokens: null });
  });

  it('changes nothing while what the agent supports is not known', () => {
    expect(keptProfileSettings({ effort: 'high', maxOutputTokens: 4000 }, undefined)).toEqual({ effort: 'high', maxOutputTokens: 4000 });
  });
});

describe('planning a skill import', () => {
  const limits = { maxFiles: 3, maxFileBytes: 1000, maxBytes: 2500, extensions: ['.md', '.txt', '.py'] };
  const file = (relativePath: string, size = 10, name = relativePath.slice(relativePath.lastIndexOf('/') + 1)) => ({ name, relativePath, size });
  const loose = (name: string, size = 10) => ({ name, relativePath: '', size });

  it('takes loose files by their names', () => {
    expect(planImport([loose('notes.txt'), loose('SKILL.md')], limits, false)).toEqual({
      skillMd: 1,
      files: [{ index: 0, path: 'notes.txt' }],
      skipped: [],
      error: null,
    });
  });

  it('drops the picked folder\u2019s own name and keeps the paths below it', () => {
    const plan = planImport([file('my-skill/SKILL.md'), file('my-skill/data/colors.txt'), file('my-skill/scripts/run.py')], limits, false);
    expect(plan.skillMd).toBe(0);
    expect(plan.files).toEqual([
      { index: 1, path: 'data/colors.txt' },
      { index: 2, path: 'scripts/run.py' },
    ]);
    expect(plan.error).toBeNull();
  });

  it('reads backslashes as separators', () => {
    expect(planImport([file('my-skill\\SKILL.md', 10, 'SKILL.md'), file('my-skill\\data\\a.txt', 10, 'a.txt')], limits, false).files).toEqual([{ index: 1, path: 'data/a.txt' }]);
  });

  it('treats a SKILL.md deeper down as a supporting file', () => {
    const plan = planImport([file('pack/SKILL.md'), file('pack/examples/SKILL.md')], limits, false);
    expect(plan.skillMd).toBe(0);
    expect(plan.files).toEqual([{ index: 1, path: 'examples/SKILL.md' }]);
  });

  it('leaves out, with the reason, what a skill may not contain', () => {
    const plan = planImport(
      [
        file('s/SKILL.md'),
        file('s/.env'),
        file('s/.git/config.txt'),
        file('s/scripts/__pycache__/run.py'),
        file('s/logo.png'),
        file('s/Makefile'),
        file('s/big.txt', 1001),
        file('s/ok.TXT'),
      ],
      limits,
      false,
    );
    expect(plan.files).toEqual([{ index: 7, path: 'ok.TXT' }]);
    expect(plan.skipped).toEqual([
      { path: '.env', reason: 'hidden file or folder' },
      { path: '.git/config.txt', reason: 'hidden file or folder' },
      { path: 'scripts/__pycache__/run.py', reason: 'inside __pycache__' },
      { path: 'logo.png', reason: 'file type not allowed' },
      { path: 'Makefile', reason: 'file type not allowed' },
      { path: 'big.txt', reason: 'larger than 1000 bytes' },
    ]);
    expect(plan.error).toBeNull();
  });

  it('leaves out compiled Python, tests and fixtures as the host import command does', () => {
    const wide = { ...limits, maxFiles: 10, extensions: ['.md', '.txt', '.py', '.json', '.pyc'] };
    const plan = planImport(
      [
        file('s/SKILL.md'),
        file('s/scripts/search.py'),
        file('s/scripts/search.pyc'),
        file('s/scripts/tests/test_core.py'),
        file('s/scripts/tests/fixtures/cases.json'),
        file('s/Fixtures/a.txt'),
        file('s/data/tests.txt'),
        file('s/data/test/notes.txt'),
      ],
      wide,
      false,
    );
    expect(plan.files).toEqual([
      { index: 1, path: 'scripts/search.py' },
      { index: 6, path: 'data/tests.txt' },
    ]);
    expect(plan.skipped).toEqual([
      { path: 'scripts/search.pyc', reason: 'compiled Python file' },
      { path: 'scripts/tests/test_core.py', reason: 'tests and fixtures' },
      { path: 'scripts/tests/fixtures/cases.json', reason: 'tests and fixtures' },
      { path: 'Fixtures/a.txt', reason: 'tests and fixtures' },
      { path: 'data/test/notes.txt', reason: 'tests and fixtures' },
    ]);
    expect(leftOutOfImport('data/colors.csv')).toBeUndefined();
    expect(leftOutOfImport('a/.cache/x.md')).toBe('hidden file or folder');
    expect(leftOutOfImport('a/__pycache__/x.md')).toBe('inside __pycache__');
  });

  it('sends SKILL.md alone when asked to, without calling the rest skipped', () => {
    expect(planImport([file('s/SKILL.md'), file('s/a.txt'), file('s/logo.png')], limits, true)).toEqual({ skillMd: 0, files: [], skipped: [], error: null });
  });

  it('cannot go ahead without exactly one SKILL.md at the top', () => {
    expect(planImport([], limits, false).error).toContain('no SKILL.md');
    expect(planImport([file('s/docs/SKILL.md'), file('s/a.txt')], limits, false)).toMatchObject({ skillMd: null, files: [] });
    expect(planImport([loose('SKILL.md'), loose('skill.md')], limits, false).error).toContain('more than one');
  });

  it('cannot go ahead with a SKILL.md that is too large, too many files, or too much in total', () => {
    expect(planImport([loose('SKILL.md', 1001)], limits, false).error).toContain('SKILL.md is larger');
    const many = planImport([loose('SKILL.md'), loose('a.txt'), loose('b.txt'), loose('c.txt'), loose('d.txt')], limits, false);
    expect(many).toMatchObject({ skillMd: null, files: [] });
    expect(many.error).toContain('at most 3 supporting files');
    expect(planImport([loose('SKILL.md', 900), loose('a.txt', 900), loose('b.txt', 900)], limits, false).error).toContain('in total');
    // Files that are left out do not count towards either limit.
    expect(planImport([loose('SKILL.md', 900), loose('a.txt', 900), loose('b.png', 900), loose('c.png'), loose('d.png')], limits, false).error).toBeNull();
    expect(planImport([loose('SKILL.md', 900), loose('a.txt', 900), loose('b.txt', 900)], limits, true).error).toBeNull();
  });
});

describe('skills in words', () => {
  it('says whether agents are given a skill', () => {
    expect(skillStatus({ enabled: true, activeVersion: 3 })).toBe('In use, version 3');
    expect(skillStatus({ enabled: false, activeVersion: 3 })).toBe('Off');
    expect(skillStatus({ enabled: false, activeVersion: null })).toBe('No version in use');
  });

  it('says why a turn would be given a skill', () => {
    const categories = [{ id: 'ui-design', label: 'UI design' }];
    expect(reasonText('always', categories)).toBe('given on every turn');
    expect(reasonText('category:ui-design', categories)).toBe('matched category UI design');
    expect(reasonText('category:gone', categories)).toBe('matched category gone');
    expect(reasonText('earlier_turn', categories)).toBe('given earlier in the chat');
    expect(reasonText('something_new', categories)).toBe('something_new');
  });

  it('reads keywords trimmed, lowercase and once each', () => {
    expect(parseKeywords(' UI, ui ,Landing   Page,,\ndashboard, ')).toEqual(['ui', 'landing page', 'dashboard']);
    expect(parseKeywords('')).toEqual([]);
    expect(parseKeywords(' , ,')).toEqual([]);
  });

  it('writes sizes in binary units', () => {
    expect(formatBytes(1)).toBe('1 byte');
    expect(formatBytes(1023)).toBe('1023 bytes');
    expect(formatBytes(262_144)).toBe('256.0 KiB');
    expect(formatBytes(1_048_576)).toBe('1.0 MiB');
    expect(formatBytes(4_194_304)).toBe('4.0 MiB');
  });
});

describe('the category list', () => {
  it('reads rows into categories', () => {
    expect(readCategories([{ id: ' ui-design ', label: ' UI design ', keywords: 'UI, landing page' }])).toEqual({
      categories: [{ id: 'ui-design', label: 'UI design', keywords: ['ui', 'landing page'] }],
      problems: {},
    });
    expect(readCategories([])).toEqual({ categories: [], problems: {} });
  });

  it('marks, by position, the rows that cannot be saved', () => {
    const { problems } = readCategories([
      { id: 'ok', label: 'Fine', keywords: '' },
      { id: 'Not An Id', label: 'x', keywords: '' },
      { id: 'ok', label: 'Twice', keywords: '' },
      { id: 'no-label', label: '  ', keywords: '' },
      { id: 'long-word', label: 'x', keywords: 'k'.repeat(41) },
      { id: 'many', label: 'x', keywords: Array.from({ length: 41 }, (_, index) => `k${index}`).join(',') },
      { id: '', label: 'x', keywords: '' },
    ]);
    expect(Object.keys(problems)).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(problems[1]).toContain('lowercase');
    expect(problems[2]).toContain('already');
    expect(problems[3]).toContain('label');
    expect(problems[4]).toContain('40 characters');
    expect(problems[5]).toContain('At most 40');
  });
});
