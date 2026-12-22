import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AgentOption, TurnUsage } from '@/api/types';
import { TooltipProvider } from '@/components/ui/tooltip';
import { SWITCH_BLOCKED } from '@/features/chats/agents';
import { sandboxLifecycleNote, sandboxPillState } from '@/features/workspace/SandboxStatusPill';
import { AgentLabel, AgentPicker } from './AgentPicker';
import { chatTotals, ChatTotalsLine, totalsRows, totalsSummary } from './ChatTotals';
import { answeredBy, answeredByMany, skillsPart, TurnUsageLine, usageParts } from './TurnUsageLine';

const agents: AgentOption[] = [
  {
    id: 'claude-code',
    label: 'Claude Code',
    models: [{ id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', provider: 'Anthropic', available: true }],
  },
  {
    id: 'codex',
    label: 'Codex',
    models: [{ id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', provider: 'OpenAI', available: true }],
  },
];

const turn: TurnUsage = {
  id: 't1',
  assistantMessageId: 'm1',
  status: 'completed',
  agentId: 'claude-code',
  modelId: 'claude-sonnet-5-5',
  inputTokens: 1000,
  outputTokens: 200,
  cacheReadTokens: 5000,
  cacheWriteTokens: 300,
  usageCostMicroUsd: 4000,
  chargedMicroUsd: 500_000,
  startedAt: '2026-12-21T10:00:00.000Z',
  finishedAt: '2026-12-21T10:00:05.000Z',
  activeMs: 4000,
  waitingMs: 0,
  firstOutputMs: 900,
  sandboxReadyMs: 100,
  sandboxCreated: false,
  requestedModelId: null,
  runtime: null,
};

const runtime: NonNullable<TurnUsage['runtime']> = {
  operation: 'chat',
  profileId: null,
  effort: null,
  maxOutputTokens: null,
  providerRetries: null,
  timeoutSeconds: 600,
  promptVersion: null,
  skills: [
    { name: 'page-layout', version: 2, contentHash: 'abc', reason: 'always' },
    { name: 'charts', version: 1, contentHash: 'def', reason: 'always' },
  ],
  skillsOutcome: 'provisioned',
  skillsRejected: [],
  attempts: [],
};

describe('the agent and model pickers of an existing chat', () => {
  const render = (disabledReason: string | null): string =>
    renderToStaticMarkup(
      <AgentPicker agents={agents} disabledReason={disabledReason} onChange={() => undefined} selection={{ agentId: 'codex', modelId: 'gpt-5.6-sol' }} />,
    );
  const buttons = (html: string): string[] => [...html.matchAll(/<button[^>]*>/g)].map((match) => match[0]);

  it('are both usable while no turn is running', () => {
    const html = render(null);
    expect(buttons(html)).toHaveLength(2);
    expect(html).not.toContain('disabled=""');
    expect(html).not.toContain('aria-describedby');
    expect(html).toContain('aria-label="Agent"');
    expect(html).toContain('aria-label="Model"');
  });

  it('are both disabled during a turn, and described by the reason', () => {
    const html = render(SWITCH_BLOCKED);
    const reasonId = /<span class="sr-only" id="([^"]+)">/.exec(html)?.[1];
    expect(reasonId).toBeDefined();
    expect(html).toContain(SWITCH_BLOCKED);
    for (const button of buttons(html)) {
      expect(button).toContain('disabled=""');
      expect(button).toContain(`aria-describedby="${reasonId ?? ''}"`);
    }
  });

  it('does not call a chat fixed where it can be changed', () => {
    const chat = { agentId: 'codex', modelId: 'gpt-5.6-sol' };
    expect(renderToStaticMarkup(<AgentLabel agents={agents} chat={chat} />)).toContain('fixed for this chat');
    const changeable = renderToStaticMarkup(<AgentLabel agents={agents} chat={chat} fixed={false} />);
    expect(changeable).not.toContain('fixed');
    expect(changeable).toContain('Codex · GPT-5.6 Sol');
  });
});

describe('who answered a turn', () => {
  it('says nothing when the turn ran on what the chat names', () => {
    expect(answeredBy(turn, agents)).toBeUndefined();
    expect(answeredBy({ ...turn, requestedAgentId: null }, agents)).toBeUndefined();
    expect(usageParts(turn, agents)).not.toContainEqual(expect.stringMatching(/Answered by|Claude Code/));
  });

  it('names the agent and the model on both sides when another model of the same agent answered', () => {
    const routed = { ...turn, modelId: 'claude-haiku-5-5', requestedModelId: 'claude-sonnet-5-5' };
    // A model the agent no longer lists is shown by its id.
    expect(answeredBy(routed, agents)).toBe('Answered by Claude Code with claude-haiku-5-5 because Claude Code with Claude Sonnet 5.5 could not be used');
  });

  it('names both when another agent answered, with the reason recorded against what was asked for', () => {
    const crossed: TurnUsage = {
      ...turn,
      agentId: 'codex',
      modelId: 'gpt-5.6-sol',
      requestedAgentId: 'claude-code',
      requestedModelId: 'claude-sonnet-5-5',
      runtime: {
        ...runtime,
        skills: [],
        skillsOutcome: 'none',
        attempts: [
          { agentId: 'claude-code', modelId: 'claude-sonnet-5-5', result: 'failed', reason: 'provider_unavailable', providerStatus: 503 },
          { agentId: 'codex', modelId: 'gpt-5.6-sol', result: 'used', reason: null },
        ],
      },
    };
    const expected = 'Answered by Codex with GPT-5.6 Sol because Claude Code with Claude Sonnet 5.5 could not be used (provider answered with an outage)';
    expect(answeredBy(crossed, agents)).toBe(expected);
    expect(usageParts(crossed, agents)[0]).toBe(expected);
    // Without the catalog the ids stand in for the labels.
    expect(answeredBy(crossed)).toBe('Answered by codex with gpt-5.6-sol because claude-code with claude-sonnet-5-5 could not be used (provider answered with an outage)');
  });

  it('handles another agent on the same model, and a record whose attempts name no agent', () => {
    const sameModel: TurnUsage = {
      ...turn,
      agentId: 'opencode',
      requestedAgentId: 'claude-code',
      runtime: { ...runtime, attempts: [{ modelId: 'claude-sonnet-5-5', result: 'skipped', reason: 'circuit_open' }] },
    };
    expect(answeredBy(sameModel, agents)).toBe(
      'Answered by opencode with Claude Sonnet 5.5 because Claude Code with Claude Sonnet 5.5 could not be used (set aside after outage answers)',
    );
    // An attempt recorded against another agent is not the reason.
    const other = { ...sameModel, runtime: { ...runtime, attempts: [{ agentId: 'codex', modelId: 'claude-sonnet-5-5', result: 'skipped' as const, reason: 'disabled' }] } };
    expect(answeredBy(other, agents)).not.toContain('(');
  });

  it('names the answering pair on every line once a chat has been answered by more than one', () => {
    const second = { ...turn, id: 't2', agentId: 'codex', modelId: 'gpt-5.6-sol' };
    expect(answeredByMany([turn])).toBe(false);
    expect(answeredByMany([turn, { ...turn, id: 't2' }])).toBe(false);
    expect(answeredByMany([turn, second])).toBe(true);
    expect(usageParts(second, agents, true)[0]).toBe('Codex · GPT-5.6 Sol');
    expect(usageParts(second, agents, false).join(' ')).not.toContain('Codex');
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <TurnUsageLine agents={agents} named usage={second} />
      </TooltipProvider>,
    );
    expect(html).toContain('Codex · GPT-5.6 Sol');
  });
});

describe('the skills of a turn', () => {
  it('keeps what was provisioned apart from what was seen in use', () => {
    expect(skillsPart({ ...runtime, skillsUsed: ['charts'] })).toBe('Skills provisioned: page-layout v2, charts v1 · used: charts');
    expect(usageParts({ ...turn, runtime: { ...runtime, skillsUsed: ['charts'] } })).toContain('Skills provisioned: page-layout v2, charts v1 · used: charts');
  });

  it('does not call a skill unused because no tool call showed it', () => {
    const part = skillsPart({ ...runtime, skillsUsed: [] });
    expect(part).toBe('Skills provisioned: page-layout v2, charts v1 · not seen in use');
    expect(part).not.toMatch(/unused|not used/);
  });

  it('says nothing about use for a turn recorded before use was looked for', () => {
    expect(skillsPart(runtime)).toBe('Skills provisioned: page-layout v2, charts v1');
  });

  it('claims nothing for skills that never reached the sandbox', () => {
    expect(skillsPart({ ...runtime, skillsOutcome: 'not_reached', skillsUsed: [] })).toBeUndefined();
    expect(skillsPart({ ...runtime, skills: [], skillsOutcome: 'none' })).toBeUndefined();
  });
});

describe('the totals of a chat', () => {
  const unreported: TurnUsage = { ...turn, id: 't2', status: 'failed', inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, usageCostMicroUsd: null, activeMs: 1500 };
  const running: TurnUsage = { ...turn, id: 't3', status: 'running', activeMs: null, inputTokens: 999_999, usageCostMicroUsd: 999_999 };

  it('adds up what the finished turns reported', () => {
    expect(chatTotals([turn, { ...turn, id: 't2' }])).toEqual({
      turns: 2,
      inputTokens: 2000,
      outputTokens: 400,
      cacheReadTokens: 10_000,
      cacheWriteTokens: 600,
      costMicroUsd: 8000,
      costedTurns: 2,
      activeMs: 8000,
    });
  });

  it('leaves out a turn that is still running, and a value no turn reported', () => {
    expect(chatTotals([turn, running]).inputTokens).toBe(1000);
    expect(chatTotals([turn, running]).turns).toBe(1);
    expect(chatTotals([unreported])).toEqual({ turns: 1, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, costMicroUsd: null, costedTurns: 0, activeMs: 1500 });
    expect(chatTotals([])).toMatchObject({ turns: 0, costMicroUsd: null });
  });

  it('shows known values only, and says how many turns an estimate covers when not all', () => {
    expect(totalsRows(chatTotals([unreported]))).toEqual([
      ['Turns', '1'],
      ['Working time', '1.5s'],
    ]);
    expect(totalsRows(chatTotals([turn, unreported]))).toEqual([
      ['Turns', '2'],
      ['Input tokens', '1,000'],
      ['Output tokens', '200'],
      ['Cache-read tokens', '5,000'],
      ['Cache-write tokens', '300'],
      ['Working time', '5.5s'],
      ['Estimated cost', '$0.0040 (1 of 2 turns reported tokens)'],
    ]);
    expect(totalsRows(chatTotals([turn])).at(-1)).toEqual(['Estimated cost', '$0.0040']);
  });

  it('labels the money as an estimate and never shows the reservation', () => {
    expect(totalsSummary(chatTotals([turn]))).toBe('This chat: 1 turn · 6.5k tokens · est. $0.0040');
    expect(totalsSummary(chatTotals([unreported]))).toBe('This chat: 1 turn');
    const html = renderToStaticMarkup(<ChatTotalsLine usage={[turn, turn]} />);
    expect(html).toContain('<details');
    expect(html).toContain('<summary');
    expect(html).toContain('This chat: 2 turns · 13k tokens · est. $0.0080');
    expect(html).toContain('It is not a bill.');
    expect(html).not.toContain('0.50');
    expect(html).not.toContain('$1.00');
  });

  it('is not shown before a turn has ended', () => {
    expect(renderToStaticMarkup(<ChatTotalsLine usage={[]} />)).toBe('');
    expect(renderToStaticMarkup(<ChatTotalsLine usage={[running]} />)).toBe('');
  });
});

describe('a sandbox that was stopped with its files saved', () => {
  const view = (status: 'none' | 'ready', lifecycle?: { state: 'none' | 'running' | 'saving' | 'stopped'; savedAt: string | null; error: string | null }) => ({
    status,
    previewLive: false,
    ...(lifecycle === undefined ? {} : { lifecycle }),
  });
  const pill = (value: ReturnType<typeof view>, hasHistory = true): string => sandboxPillState({ view: value, error: undefined }, hasHistory);

  it('is read as before when the server reports no lifecycle', () => {
    expect(pill(view('none'))).toBe('expired');
    expect(pill(view('none'), false)).toBe('none');
    expect(pill(view('ready'))).toBe('ready');
    expect(sandboxLifecycleNote(view('none'))).toBeNull();
    expect(sandboxLifecycleNote(null)).toBeNull();
  });

  it('is not called expired, and says when the files were saved and that they come back', () => {
    const stopped = view('none', { state: 'stopped', savedAt: '2026-12-21T09:05:07.000Z', error: null });
    expect(pill(stopped)).toBe('stopped');
    const note = sandboxLifecycleNote(stopped) ?? '';
    expect(note).toMatch(/^Stopped to save resources\. Files were saved \d{2} Dec 2026, \d{2}:\d{2}:\d{2} and come back with your next message\.$/);
    expect(sandboxLifecycleNote(view('none', { state: 'stopped', savedAt: null, error: null }))).toBe(
      'Stopped to save resources. Files were saved and come back with your next message.',
    );
  });

  it('says that files are being saved, and that a save which failed kept the sandbox', () => {
    const saving = view('ready', { state: 'saving', savedAt: null, error: null });
    expect(pill(saving)).toBe('saving');
    expect(sandboxLifecycleNote(saving)).toBe('Saving files...');
    const failed = view('ready', { state: 'running', savedAt: null, error: 'archive_failed' });
    expect(pill(failed)).toBe('ready');
    expect(sandboxLifecycleNote(failed)).toBe('The last save did not complete; the sandbox was kept.');
    expect(sandboxLifecycleNote(failed)).not.toContain('archive_failed');
  });

  it('adds nothing for a running sandbox', () => {
    const live = view('ready', { state: 'running', savedAt: null, error: null });
    expect(pill(live)).toBe('ready');
    expect(sandboxLifecycleNote(live)).toBeNull();
  });
});
