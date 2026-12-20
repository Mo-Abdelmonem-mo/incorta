import { describe, expect, it } from 'vitest';
import type { AgentOption } from '@/api/types';
import { chatIdFromPath, chatPath } from '@/lib/router';
import { defaultSelection, describeChatAgent, selectAgent, titleFromPrompt } from './agents';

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
