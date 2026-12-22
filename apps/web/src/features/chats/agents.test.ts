import { describe, expect, it } from 'vitest';
import type { AgentOption } from '@/api/types';
import { adminPath, chatIdFromPath, chatPath, routeFromPath } from '@/lib/router';
import { attemptReasonText, defaultSelection, describeChatAgent, modelLabel, pairInWords, profileChoices, selectAgent, SWITCH_BLOCKED, switchedText, titleFromPrompt } from './agents';

const model = (id: string, available: boolean) => ({ id, label: id.toUpperCase(), provider: 'P', available });
const agents: AgentOption[] = [
  { id: 'claude-code', label: 'Claude Code', models: [model('sonnet', false), model('haiku', false)] },
  { id: 'opencode', label: 'OpenCode', models: [model('sonnet', false), model('gpt', true)] },
];

describe('agent and model selection', () => {
  it('starts on a configured model when there is one', () => {
    expect(defaultSelection(agents)).toEqual({ agentId: 'opencode', modelId: 'gpt' });
  });

  it('still offers a choice when nothing is configured', () => {
    const none = agents.map((agent) => ({ ...agent, models: agent.models.map((option) => ({ ...option, available: false })) }));
    expect(defaultSelection(none)).toEqual({ agentId: 'claude-code', modelId: 'sonnet' });
    expect(defaultSelection([])).toBeNull();
  });

  it('keeps the model across an agent change only when the new agent can run it', () => {
    expect(selectAgent(agents, 'opencode', { agentId: 'claude-code', modelId: 'sonnet' })).toEqual({ agentId: 'opencode', modelId: 'sonnet' });
    expect(selectAgent(agents, 'claude-code', { agentId: 'opencode', modelId: 'gpt' })).toEqual({ agentId: 'claude-code', modelId: 'sonnet' });
  });

  it('labels a chat from the catalog and falls back to ids', () => {
    expect(describeChatAgent({ agentId: 'opencode', modelId: 'gpt' }, agents)).toEqual({ agent: 'OpenCode', model: 'GPT' });
    expect(describeChatAgent({ agentId: 'x', modelId: 'y' }, undefined)).toEqual({ agent: 'x', model: 'y' });
  });
});

describe('titleFromPrompt', () => {
  it('uses the first line, shortened', () => {
    expect(titleFromPrompt('  Build a   to-do app\nwith React')).toBe('Build a to-do app');
    expect(titleFromPrompt('x'.repeat(80))).toHaveLength(60);
    expect(titleFromPrompt('   ')).toBe('New chat');
  });
});

describe('chat routes', () => {
  it('round-trips a chat id through its path', () => {
    expect(chatIdFromPath(chatPath('abc-123'))).toBe('abc-123');
    expect(chatPath(null)).toBe('/');
  });

  it('treats every other path as "no chat"', () => {
    for (const path of ['/', '/c', '/c/', '/c/a/b', '/files', '/c/%E0%A4%A']) expect(chatIdFromPath(path)).toBeNull();
  });
});

describe('control center routes', () => {
  it('maps the four screens to paths and back', () => {
    for (const screen of ['overview', 'agents', 'playground', 'limits'] as const) {
      expect(routeFromPath(adminPath(screen))).toEqual({ kind: 'admin', screen });
    }
    expect(adminPath('overview')).toBe('/admin');
    expect(routeFromPath('/admin/')).toEqual({ kind: 'admin', screen: 'overview' });
    expect(routeFromPath('/admin/unknown')).toEqual({ kind: 'admin', screen: 'overview' });
  });

  it('leaves every other path to the workspace', () => {
    for (const path of ['/', '/c/abc', '/administrator', '/admin/agents/extra', '/c/admin']) expect(routeFromPath(path)).toEqual({ kind: 'workspace' });
  });
});

describe('profile shortcuts', () => {
  it('always lists the four profiles in order, with what each one sets', () => {
    const choices = profileChoices(
      [
        { id: 'balanced', agentId: 'opencode', modelId: 'gpt', effort: null, available: true },
        { id: 'fast', agentId: 'opencode', modelId: 'gpt', effort: null, available: true },
      ],
      agents,
    );
    expect(choices.map((choice) => choice.label)).toEqual(['Fast', 'Balanced', 'Quality', 'Economy']);
    expect(choices[0]).toMatchObject({ selection: { agentId: 'opencode', modelId: 'gpt' }, detail: 'OpenCode \u00b7 GPT', unavailable: null });
  });

  it('disables a profile the server did not send, or whose provider has no credential, and says why', () => {
    const choices = profileChoices([{ id: 'quality', agentId: 'claude-code', modelId: 'sonnet', effort: null, available: false }], agents);
    expect(choices.find((choice) => choice.id === 'quality')).toMatchObject({ selection: null, unavailable: 'P is not configured' });
    expect(choices.find((choice) => choice.id === 'fast')).toMatchObject({ selection: null, detail: null, unavailable: 'Not offered right now' });
    // A profile that names a model the agent list no longer has cannot be picked either.
    expect(profileChoices([{ id: 'fast', agentId: 'opencode', modelId: 'gone', effort: null, available: true }], agents)[0]?.selection).toBeNull();
  });
});

describe('changing the agent and model of a chat', () => {
  it('says who answers from the next message, and what is and is not carried over', () => {
    expect(switchedText({ agentId: 'opencode', modelId: 'gpt' }, agents)).toBe(
      'From the next message, OpenCode with GPT answers. Your files and the conversation so far are carried over; the previous agent\u2019s own session is not.',
    );
    // While the catalog is not loaded the ids stand in.
    expect(switchedText({ agentId: 'codex', modelId: 'gpt-5.6-sol' }, undefined)).toContain('codex with gpt-5.6-sol answers');
  });

  it('names a model by its label whichever agent lists it, and by its id when none does', () => {
    expect(modelLabel(agents, 'gpt')).toBe('GPT');
    expect(modelLabel(agents, 'gone')).toBe('gone');
    expect(pairInWords({ agentId: 'claude-code', modelId: 'gpt' }, agents)).toBe('Claude Code with GPT');
  });

  it('says why the pickers are off during a turn', () => {
    expect(SWITCH_BLOCKED).toContain('while a turn is running or waiting for an answer');
  });

  it('puts a reason for passing a model over in words, for the screen and the line under an answer alike', () => {
    expect(attemptReasonText('circuit_open')).toBe('set aside after outage answers');
    expect(attemptReasonText('something_new')).toBe('something_new');
    expect(attemptReasonText(null)).toBe('');
  });
});
