/**
 * Which of the skills a turn was given did the agent visibly use.
 *
 * "Provisioned" means the files were placed in the sandbox before the agent started. "Used"
 * means a tool call of the turn pointed into the skill's directory, or named the skill to the
 * agent's own skill tool. That is all this can know, and it is deliberately narrow.
 *
 * What counts as evidence, for a skill named N:
 *   - a tool call whose command or path argument contains `.claude/skills/N` or
 *     `.agents/skills/N` as a whole directory name: `~/.claude/skills/N/scripts/search.py`,
 *     `$HOME/.agents/skills/N`, `/home/agent/.claude/skills/N/data/x.csv`, or
 *     `cd ~/.claude/skills/N && python3 scripts/search.py`;
 *   - a call of the agent's skill tool (`Skill` in Claude Code, `skill` in OpenCode) that names N.
 *
 * What does not count:
 *   - a skill the model followed from the description or instructions already in its context,
 *     without any tool call. The agent loads SKILL.md itself; there is no event for that, so
 *     such use cannot be detected and the skill is reported as provisioned only;
 *   - the path appearing in text: an answer, a question to the user, the content of a file
 *     being written, or the text a search looks for;
 *   - a tool that writes or edits a file, wherever the file is: changing a skill is not using it;
 *   - a command that reaches the directory without spelling it (a glob such as
 *     `~/.claude/skills/*`, a variable, a relative path after an earlier `cd`).
 *
 * So an empty result is not proof that a skill was ignored, and a name in the result is proof
 * only that the agent asked for something inside it, not that the command succeeded.
 */

const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** Tools that change files. Their arguments say where something was written, not what was read or run. */
const WRITING_TOOLS: ReadonlyArray<string> = ['write', 'edit', 'multiedit', 'notebookedit', 'apply_patch', 'patch'];
/** Arguments that hold a command line or a place in the file system, across the agents' tools. */
const COMMAND_AND_PATH_KEYS: ReadonlyArray<string> = [
  'command', 'cmd', 'args', 'argv', 'script', 'path', 'paths', 'file_path', 'filePath', 'file', 'directory', 'dir', 'cwd', 'workdir',
];
/**
 * How the agents' own skill tools name the skill they load. The tool names are the adapters'
 * (`Skill`, `skill`); the argument names are the agents' own and were not seen in a recorded
 * turn, so all three are accepted.
 */
const SKILL_TOOL_KEYS: ReadonlyArray<string> = ['skill', 'name', 'command'];

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The strings of a command or path argument: the value itself, or the strings of a list (a command given as words). */
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === 'string');
  return [];
}

/**
 * Names of the provisioned skills that the tool calls show in use, in the order they were
 * given, each once. `toolCalls` are the `tool-input-available` chunks of the turn, or just
 * their `{ toolName, input }`; anything else in the list is passed over. Never throws.
 */
export function skillsUsedBy(provisioned: ReadonlyArray<string>, toolCalls: Iterable<unknown>): string[] {
  // The directory name has to end where the skill's name ends: `ui` is not found in `ui-kit`.
  const skills = [...new Set(provisioned)]
    .filter((name) => NAME.test(name))
    .map((name) => ({ name, directory: new RegExp(`(?:^|[^A-Za-z0-9_.-])\\.(?:claude|agents)/skills/${name}(?![A-Za-z0-9_-])`) }));
  const used = new Set<string>();
  if (skills.length === 0) return [];

  for (const call of toolCalls) {
    if (!isRecord(call) || typeof call['toolName'] !== 'string' || !isRecord(call['input'])) continue;
    const tool = call['toolName'].toLowerCase();
    const input = call['input'];
    if (tool === 'skill') {
      const named = SKILL_TOOL_KEYS.flatMap((key) => strings(input[key]));
      for (const skill of skills) if (named.includes(skill.name)) used.add(skill.name);
      continue;
    }
    if (WRITING_TOOLS.includes(tool)) continue;
    // A glob's pattern is a place; a search's pattern is text to look for, which proves nothing.
    const places = [...COMMAND_AND_PATH_KEYS, ...(tool === 'glob' ? ['pattern'] : [])].flatMap((key) => strings(input[key]));
    for (const skill of skills) {
      if (!used.has(skill.name) && places.some((place) => skill.directory.test(place))) used.add(skill.name);
    }
  }
  return skills.map((skill) => skill.name).filter((name) => used.has(name));
}
