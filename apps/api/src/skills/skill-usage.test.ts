import { describe, expect, it } from 'vitest';
import { skillsUsedBy } from './skill-usage.js';

const GIVEN = ['ui-ux-pro-max', 'ui', 'page-design'];
const call = (toolName: string, input: unknown): unknown => ({ type: 'tool-input-available', toolCallId: 'c1', toolName, input });
const used = (...calls: unknown[]): string[] => skillsUsedBy(GIVEN, calls);

describe('which provisioned skills a turn used', () => {
  it.each([
    ['a script run from the home directory', call('bash', { command: 'python3 ~/.claude/skills/ui-ux-pro-max/scripts/search.py "fintech" --design-system' })],
    ['the $HOME spelling', call('bash', { command: 'python3 "$HOME/.claude/skills/ui-ux-pro-max/scripts/search.py" x' })],
    ['the ${HOME} spelling', call('bash', { command: 'ls ${HOME}/.agents/skills/ui-ux-pro-max' })],
    ['an absolute path', call('read', { file_path: '/home/agent/.claude/skills/ui-ux-pro-max/data/colors.csv' })],
    ['the other agents\' directory', call('read', { filePath: '/home/agent/.agents/skills/ui-ux-pro-max/SKILL.md' })],
    ['a change of directory into the skill', call('bash', { command: 'cd ~/.claude/skills/ui-ux-pro-max && python3 scripts/search.py x' })],
    ['a path relative to the home directory', call('bash', { command: 'cat .claude/skills/ui-ux-pro-max/SKILL.md' })],
    ['a search inside the skill', call('grep', { pattern: 'glass', path: '/home/agent/.claude/skills/ui-ux-pro-max/data' })],
    ['a glob inside the skill', call('glob', { pattern: '/home/agent/.claude/skills/ui-ux-pro-max/data/*.csv' })],
    ['a command given as words', call('shell', { command: ['python3', '/home/agent/.agents/skills/ui-ux-pro-max/scripts/search.py', 'x'] })],
    ['a working directory', call('shell', { command: ['ls'], workdir: '/home/agent/.agents/skills/ui-ux-pro-max' })],
    ['the path in quotes', call('bash', { command: `python3 '/home/agent/.claude/skills/ui-ux-pro-max/scripts/search.py'` })],
    ['Claude Code\'s skill tool', call('Skill', { skill: 'ui-ux-pro-max' })],
    ['OpenCode\'s skill tool', call('skill', { name: 'ui-ux-pro-max' })],
  ])('counts %s', (_case, toolCall) => {
    expect(used(toolCall)).toEqual(['ui-ux-pro-max']);
  });

  it.each([
    ['a command elsewhere', call('bash', { command: 'python3 /workspace/scripts/search.py' })],
    ['a skill with a longer name', call('bash', { command: 'ls ~/.claude/skills/ui-ux-pro-max-2/' })],
    ['another directory that ends the same way', call('bash', { command: 'ls /workspace/my.claude/skills/ui-ux-pro-max/' })],
    ['a folder of that name that is not a skills folder', call('bash', { command: 'ls /workspace/skills/ui-ux-pro-max/' })],
    ['the whole skills folder', call('bash', { command: 'ls ~/.claude/skills/' })],
    ['a file written into the skill', call('write', { file_path: '/home/agent/.claude/skills/ui-ux-pro-max/notes.md', content: 'x' })],
    ['a file edited in the skill', call('Edit', { file_path: '/home/agent/.claude/skills/ui-ux-pro-max/SKILL.md', old_string: 'a', new_string: 'b' })],
    ['the path in the content of a file written elsewhere', call('write', { file_path: '/workspace/README.md', content: 'Run ~/.claude/skills/ui-ux-pro-max/scripts/search.py' })],
    ['the path in a question to the user', call('askUserQuestions', { questions: [{ id: 'q', question: 'May I run ~/.claude/skills/ui-ux-pro-max/scripts/search.py?' }] })],
    ['the path in a description beside another command', call('bash', { command: 'ls /workspace', description: 'Not ~/.claude/skills/ui-ux-pro-max/' })],
    ['a search for the path as text', call('grep', { pattern: '.claude/skills/ui-ux-pro-max/', path: '/workspace' })],
    ['a skill tool naming another skill', call('Skill', { skill: 'something-else' })],
    ['a skill named in a tool that is not the skill tool', call('bash', { name: 'ui-ux-pro-max', command: 'true' })],
  ])('does not count %s', (_case, toolCall) => {
    expect(used(toolCall)).toEqual([]);
  });

  it('tells skills apart whose names start the same, and lists each once in the order given', () => {
    expect(used(call('bash', { command: 'ls ~/.claude/skills/ui-ux-pro-max/data' }))).toEqual(['ui-ux-pro-max']);
    expect(used(call('bash', { command: 'ls ~/.claude/skills/ui/' }))).toEqual(['ui']);
    expect(
      used(
        call('read', { file_path: '/home/agent/.claude/skills/page-design/SKILL.md' }),
        call('bash', { command: 'cat ~/.claude/skills/ui/SKILL.md ~/.claude/skills/ui-ux-pro-max/SKILL.md' }),
        call('bash', { command: 'cat ~/.claude/skills/ui/SKILL.md' }),
      ),
    ).toEqual(['ui-ux-pro-max', 'ui', 'page-design']);
  });

  it('reports only skills that were provisioned', () => {
    expect(skillsUsedBy(['page-design'], [call('bash', { command: 'ls ~/.claude/skills/ui-ux-pro-max/' })])).toEqual([]);
    expect(skillsUsedBy([], [call('bash', { command: 'ls ~/.claude/skills/ui-ux-pro-max/' })])).toEqual([]);
    expect(skillsUsedBy(['ui-ux-pro-max', 'ui-ux-pro-max'], [call('Skill', { skill: 'ui-ux-pro-max' })])).toEqual(['ui-ux-pro-max']);
  });

  it('passes over anything that is not a tool call, and a name that could not be a skill, without throwing', () => {
    const odd: unknown[] = [null, undefined, 7, 'bash', [], {}, { toolName: 'bash' }, { toolName: 'bash', input: null }, { toolName: 'bash', input: 'ls' },
      { toolName: 7, input: { command: 'ls ~/.claude/skills/ui/' } }, { toolName: 'bash', input: { command: 7, path: { nested: '~/.claude/skills/ui/' } } },
      { type: 'text-delta', id: 't', delta: '~/.claude/skills/ui/' }];
    expect(used(...odd)).toEqual([]);
    expect(skillsUsedBy(['(.*)', '', 'a/b'], [call('bash', { command: 'ls ~/.claude/skills/x/ ~/.claude/skills/a/b' })])).toEqual([]);
    // A set, a generator: anything that can be walked once.
    expect(skillsUsedBy(GIVEN, new Set([call('Skill', { skill: 'ui' })]))).toEqual(['ui']);
  });
});
