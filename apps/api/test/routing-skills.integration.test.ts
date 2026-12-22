import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readSkillDirectory } from '../src/skills/skill-directory.js';
import { Sessions } from '../src/auth/principal.js';
import { HarnessAgentRunner } from '../src/turns/harness-agent-runner.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, textOf, until } from './support/backend.js';
import { NO_POOL, sandboxes, sh } from './support/sandbox.js';
import { REPLY, run as runCommand, RUN_DONE, ScriptedProvider, STAND_INS } from './support/scripted-provider.js';

/**
 * Skills, effort settings and fallback through the real harness and the real agent CLIs in real
 * sandboxes. Only the model provider is a local script: nothing here calls Anthropic or OpenAI,
 * and nothing here is evidence of what a live provider does with these settings.
 */
const ANTHROPIC_CANARY = `canary-anthropic-${crypto.randomUUID()}`;
const OPENAI_CANARY = `canary-openai-${crypto.randomUUID()}`;
const ADMIN_EMAIL = 'routing-skills-admin@example.test';
const ADMIN_PASSWORD = 'a synthetic test password';

const SONNET = 'claude-sonnet-5-5';
const HAIKU = 'claude-haiku-5-5';
const SKILL = 'page-layout';
const V1_MARKER = 'layout-rule-one-4d1c';
const V2_MARKER = 'layout-rule-two-9b7e';
const GRID = '# Grid\n\nTwelve columns, 24 px gutters.\n';
const skillMd = (marker: string): string =>
  `---\nname: ${SKILL}\ndescription: How this team lays out a page. Use for any page or screen.\n---\n# Page layout\n\nRule: ${marker}.\n`;

interface Usage {
  id: string;
  status: string;
  modelId: string;
  requestedModelId: string | null;
  runtime: {
    effort: string | null;
    maxOutputTokens: number | null;
    skills: Array<{ name: string; version: number; contentHash: string; reason: string }>;
    skillsOutcome: string;
    skillsUsed?: string[];
    attempts: Array<{ agentId: string; modelId: string; result: string; reason: string | null; providerStatus?: number }>;
  } | null;
}
interface ModelBody {
  model?: string;
  max_tokens?: number;
  output_config?: { effort?: string };
  reasoning?: { effort?: string };
}

describe('skills, effort and fallback through the harness, with a scripted provider', () => {
  const config = testConfig({ ANTHROPIC_API_KEY: ANTHROPIC_CANARY, OPENAI_API_KEY: OPENAI_CANARY, OPENAI_SPEND_LIMIT_USD: '5' });
  const provider = new ScriptedProvider();
  let api: TestApi;
  let admin: TestUser;
  let user: TestUser;
  let defaultRoute: Record<string, unknown>;
  const chatIds: string[] = [];

  const createChat = async (agentId: string, modelId: string, profileId?: string): Promise<string> => {
    const { id } = await user.json<{ id: string }>('POST', '/chats', { agentId, modelId, ...(profileId === undefined ? {} : { profileId }) });
    chatIds.push(id);
    return id;
  };
  const sandboxOf = async (chatId: string): Promise<string> =>
    (await api.database.query<{ sandbox_id: string }>('select sandbox_id from chats where id = $1', [chatId])).rows[0]?.sandbox_id ?? '';
  const inSandbox = async (chatId: string, command: string): Promise<string> => sh(await sandboxes.attach(await sandboxOf(chatId)), command);
  const lastUsage = async (chatId: string): Promise<Usage> => {
    const last = (await user.json<Usage[]>('GET', `/chats/${chatId}/turns`)).at(-1);
    if (last === undefined) throw new Error('The chat has no turn.');
    return last;
  };
  /** Runs one turn and returns its text, its record and the bodies of the model requests it caused. */
  const run = async (chatId: string, text: string): Promise<{ text: string; turn: Usage; bodies: ModelBody[] }> => {
    const before = provider.modelRequests().length;
    const response = await user.send(chatId, text);
    if (response.status !== 200) throw new Error(`The turn was refused: ${response.status} ${await response.text()}`);
    const chunks = await readStream(response);
    await until(async () => (await lastUsage(chatId)).status !== 'running', 30_000);
    const bodies = provider.modelRequests().slice(before).map((request) => JSON.parse(request.body) as ModelBody);
    return { text: textOf(chunks), turn: await lastUsage(chatId), bodies };
  };
  const setRoute = (changes: Record<string, unknown>): Promise<unknown> => admin.json('PUT', '/admin/routing/routes/chat', { ...defaultRoute, ...changes });
  const skillFile = (home: string, path: string): string => `cat ${home}/skills/${SKILL}/${path} 2>/dev/null || echo MISSING`;

  beforeAll(async () => {
    await provider.start();
    await resetTestData(config);
    api = await startApi(config, new HarnessAgentRunner(sandboxes, config, STAND_INS, NO_POOL));
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const signedIn = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
    if (signedIn === undefined) throw new Error('The administrator could not sign in.');
    admin = signedIn;
    user = await TestUser.signIn(api.url);
    defaultRoute = (await admin.json<{ routes: { chat: Record<string, unknown> } }>('GET', '/admin/routing')).routes.chat;
    // The breaker has its own tests; here every outage is meant to reach the agent.
    await admin.json('PUT', '/admin/routing/breaker', { failureThreshold: 10, cooldownSeconds: 60 });
  });

  afterAll(async () => {
    for (const chatId of chatIds) await user.request('DELETE', `/chats/${chatId}`);
    await api.database.query('delete from skills');
    await api.close();
    await provider.stop();
  });

  describe('an approved skill', () => {
    let claude: string;
    let hash1: string;

    it('is written into the sandbox by the Claude Code adapter before the agent starts, files included', async () => {
      const imported = await admin.json<{ version: number; skill: { versions: Array<{ version: number; contentHash: string }> } }>(
        'POST',
        '/admin/skills/import',
        { skillMd: skillMd(V1_MARKER), files: [{ path: 'reference/grid.md', content: GRID }], note: 'first' },
      );
      expect(imported.version).toBe(1);
      hash1 = imported.skill.versions.find((version) => version.version === 1)?.contentHash ?? '';
      await admin.json('PUT', `/admin/skills/${SKILL}/active`, { version: 1 });
      await admin.json('PUT', `/admin/skills/${SKILL}`, { agents: ['claude-code', 'opencode'], alwaysOn: true, enabled: true });

      claude = await createChat('claude-code', SONNET);
      const { text, turn } = await run(claude, 'Say hello.');
      expect(text).toBe(REPLY);
      expect(turn.runtime).toMatchObject({
        skills: [{ name: SKILL, version: 1, contentHash: hash1, reason: 'always' }],
        skillsOutcome: 'provisioned',
      });
      expect(await inSandbox(claude, skillFile('/home/node/.claude', 'SKILL.md'))).toContain(V1_MARKER);
      expect(await inSandbox(claude, skillFile('/home/node/.claude', 'reference/grid.md'))).toBe(GRID.trim());
      // The files belong to the sandbox user: nothing was placed with more rights than the agent has.
      expect(await inSandbox(claude, `stat -c %U /home/node/.claude/skills/${SKILL}/SKILL.md`)).toBe('node');
    });

    it('is replaced by a newer active version, put back by a rollback and removed when it is disabled', async () => {
      await admin.json('POST', '/admin/skills/import', { skillMd: skillMd(V2_MARKER), files: [], note: 'second' });
      // Stored is not active: the next turn still gets version 1.
      expect((await run(claude, 'And again.')).turn.runtime?.skills[0]?.version).toBe(1);

      await admin.json('PUT', `/admin/skills/${SKILL}/active`, { version: 2 });
      expect((await run(claude, 'And again.')).turn.runtime?.skills[0]?.version).toBe(2);
      const second = await inSandbox(claude, skillFile('/home/node/.claude', 'SKILL.md'));
      expect([second.includes(V2_MARKER), second.includes(V1_MARKER)]).toEqual([true, false]);
      // Version 2 has no supporting file, so the one of version 1 is gone.
      expect(await inSandbox(claude, skillFile('/home/node/.claude', 'reference/grid.md'))).toBe('MISSING');

      await admin.json('PUT', `/admin/skills/${SKILL}/active`, { version: 1 });
      expect((await run(claude, 'And again.')).turn.runtime?.skills[0]).toMatchObject({ version: 1, contentHash: hash1 });
      expect(await inSandbox(claude, skillFile('/home/node/.claude', 'SKILL.md'))).toContain(V1_MARKER);
      expect(await inSandbox(claude, skillFile('/home/node/.claude', 'reference/grid.md'))).toBe(GRID.trim());

      await admin.json('PUT', `/admin/skills/${SKILL}`, { enabled: false });
      const without = await run(claude, 'And again.');
      expect(without.turn.runtime).toMatchObject({ skills: [], skillsOutcome: 'none' });
      expect(await inSandbox(claude, skillFile('/home/node/.claude', 'SKILL.md'))).toBe('MISSING');
      await admin.json('PUT', `/admin/skills/${SKILL}`, { enabled: true });
    });

    it('is written where OpenCode looks for skills, and withheld from an agent it is not approved for', async () => {
      const opencode = await createChat('opencode', SONNET);
      const { text, turn } = await run(opencode, 'Say hello.');
      expect(text).toBe(REPLY);
      expect(turn.runtime).toMatchObject({ skills: [{ name: SKILL, version: 1 }], skillsOutcome: 'provisioned' });
      expect(await inSandbox(opencode, skillFile('/home/node/.agents', 'SKILL.md'))).toContain(V1_MARKER);
      expect(await inSandbox(opencode, skillFile('/home/node/.agents', 'reference/grid.md'))).toBe(GRID.trim());

      await admin.json('PUT', `/admin/skills/${SKILL}`, { agents: ['claude-code'] });
      expect((await run(opencode, 'And again.')).turn.runtime).toMatchObject({ skills: [], skillsOutcome: 'none' });
      expect(await inSandbox(opencode, skillFile('/home/node/.agents', 'SKILL.md'))).toBe('MISSING');
      await admin.json('PUT', `/admin/skills/${SKILL}`, { enabled: false });
    });

    it('is written where Codex looks for skills, offered to its model, and removed when it is switched off', async () => {
      await admin.json('PUT', `/admin/skills/${SKILL}`, { agents: ['codex'], enabled: true });
      const codex = await createChat('codex', 'gpt-5.4-mini');
      const { text, turn, bodies } = await run(codex, 'Say hello.');
      expect(text).toBe(REPLY);
      expect(turn.runtime).toMatchObject({ skills: [{ name: SKILL, version: 1, contentHash: hash1 }], skillsOutcome: 'provisioned' });
      expect(await inSandbox(codex, skillFile('/home/node/.agents', 'SKILL.md'))).toContain(V1_MARKER);
      expect(await inSandbox(codex, skillFile('/home/node/.agents', 'reference/grid.md'))).toBe(GRID.trim());
      // The agent lists the skill to its model by name and description; the model decides whether to read it.
      expect(JSON.stringify(bodies.at(-1))).toContain('How this team lays out a page.');

      await admin.json('PUT', `/admin/skills/${SKILL}`, { enabled: false });
      const without = await run(codex, 'And again.');
      expect(without.turn.runtime).toMatchObject({ skills: [], skillsOutcome: 'none' });
      expect(await inSandbox(codex, skillFile('/home/node/.agents', 'SKILL.md'))).toBe('MISSING');
    });
  });

  describe('effort and the answer limit', () => {
    it("reach the provider through Claude Code, from the route and from a chat's profile", async () => {
      await setRoute({ effort: 'high' });
      const chat = await createChat('claude-code', SONNET);
      const high = await run(chat, 'Say hello.');
      expect(high.bodies.at(-1)?.output_config?.effort).toBe('high');
      expect(high.turn.runtime).toMatchObject({ effort: 'high', maxOutputTokens: null });

      await setRoute({ effort: 'medium' });
      expect((await run(chat, 'And again.')).bodies.at(-1)?.output_config?.effort).toBe('medium');

      // The Fast profile: low effort and a small answer, on its own pair.
      const profile = await admin.request('PUT', '/admin/profiles/fast', { agentId: 'claude-code', modelId: HAIKU, effort: 'low', maxOutputTokens: 2048 });
      expect(profile.ok).toBe(true);
      const fast = await createChat('claude-code', HAIKU, 'fast');
      const low = await run(fast, 'Say hello.');
      expect(low.bodies.at(-1)).toMatchObject({ model: HAIKU, max_tokens: 2048, output_config: { effort: 'low' } });
      expect(low.turn.runtime).toMatchObject({ effort: 'low', maxOutputTokens: 2048 });
      // No request of the turn, the agent's own session title included, asked for more than the limit.
      expect(low.bodies.every((body) => (body.max_tokens ?? 0) <= 2048)).toBe(true);
    });

    it('reach the provider through OpenCode for both providers, as far as OpenCode can pass them on', async () => {
      await setRoute({ effort: 'high' });
      const openai = await createChat('opencode', 'gpt-5.6-sol');
      expect((await run(openai, 'Say hello.')).bodies.at(-1)?.reasoning?.effort).toBe('high');
      const anthropic = await createChat('opencode', SONNET);
      expect((await run(anthropic, 'Say hello.')).bodies.at(-1)?.output_config?.effort).toBe('high');

      await setRoute({ effort: 'low' });
      expect((await run(openai, 'And again.')).bodies.at(-1)?.reasoning?.effort).toBe('low');
      expect((await run(anthropic, 'And again.')).bodies.at(-1)?.output_config?.effort).toBe('low');
      await setRoute({ effort: 'medium' });
      expect((await run(anthropic, 'Once more.')).bodies.at(-1)?.output_config?.effort).toBe('medium');
      expect((await run(openai, 'Once more.')).bodies.at(-1)?.reasoning?.effort).toBe('medium');

      // OpenCode has no setting for the size of the answer: asking for one is refused, not dropped.
      const refused = await admin.request('PUT', '/admin/routing/routes/chat', { ...defaultRoute, maxOutputTokens: 2048 });
      expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([422, 'unsupported_parameter']);
      await setRoute({});
    });
  });

  describe('an outage of the requested model', () => {
    it('moves a Claude Code turn to the fallback, with its files, before anything was produced', async () => {
      await setRoute({ allowedAgents: ['claude-code'], providerRetries: 0, fallbacks: [{ agentId: 'claude-code', modelId: HAIKU }] });
      const chat = await createChat('claude-code', SONNET);
      expect((await run(chat, 'An earlier question.')).text).toBe(REPLY);
      const before = await sandboxOf(chat);
      await inSandbox(chat, 'echo kept > /workspace/kept.txt');
      provider.down.add(SONNET);
      const { text, turn, bodies } = await run(chat, 'Say hello.').finally(() => provider.down.delete(SONNET));
      expect(text).toBe(REPLY);
      expect([turn.status, turn.modelId, turn.requestedModelId]).toEqual(['completed', HAIKU, SONNET]);
      expect(turn.runtime?.attempts).toEqual([
        { agentId: 'claude-code', modelId: SONNET, result: 'failed', reason: 'provider_unavailable', providerStatus: 503 },
        { agentId: 'claude-code', modelId: HAIKU, result: 'used', reason: null },
      ]);
      // With its own repeats switched off the agent asked the model that was down once for the
      // turn and once for its own session title, where it would otherwise go on for minutes.
      expect(bodies.filter((body) => body.model === SONNET).length).toBeLessThanOrEqual(2);
      expect(bodies.at(-1)?.model).toBe(HAIKU);
      // The attempt that failed left the message in its own session. The fallback runs in a new
      // session in a new sandbox, is told what was said before, and gets this message once.
      expect(JSON.stringify(bodies.at(-1)).split('Say hello.').length - 1).toBe(1);
      expect(JSON.stringify(bodies.at(-1))).toContain('An earlier question.');
      expect(await sandboxOf(chat)).not.toBe(before);
      expect(await inSandbox(chat, 'cat /workspace/kept.txt')).toBe('kept');
      const abandoned = await api.database.query<{ abandoned: string }>('select abandoned_microusd as abandoned from turns where id = $1', [turn.id]);
      expect(Number(abandoned.rows[0]?.abandoned)).toBe(config.turns.reservationMicroUsd);

      // The chat goes on with the model its user chose, and still has its files.
      const next = await run(chat, 'And again.');
      expect([next.text, next.turn.modelId, next.turn.requestedModelId]).toEqual([REPLY, SONNET, null]);
      expect(await inSandbox(chat, 'cat /workspace/kept.txt')).toBe('kept');
      // From then on it stays where it is.
      const sandboxId = await sandboxOf(chat);
      await run(chat, 'Once more.');
      expect(await sandboxOf(chat)).toBe(sandboxId);
    });

    it('ends the turn when there is no fallback, and leaves the chat able to take the next message', async () => {
      await setRoute({ allowedAgents: ['claude-code'], providerRetries: 0 });
      const chat = await createChat('claude-code', SONNET);
      provider.down.add(SONNET);
      const failed = await run(chat, 'Say hello.').finally(() => provider.down.delete(SONNET));
      expect([failed.turn.status, failed.text]).toEqual(['failed', '']);
      expect(failed.turn.runtime?.attempts).toEqual([{ agentId: 'claude-code', modelId: SONNET, result: 'failed', reason: 'provider_unavailable', providerStatus: 503 }]);
      // The first turn of the chat failed with the agent still in the sandbox: the next one rejoins it.
      const sandboxId = await sandboxOf(chat);
      const next = await run(chat, 'Say hello.');
      expect([next.turn.status, next.text, await sandboxOf(chat)]).toEqual(['completed', REPLY, sandboxId]);
      await setRoute({});
    });

    it('does not treat a refused request as an outage, for either agent, and the chat still works afterwards', async () => {
      await setRoute({ fallbacks: [{ agentId: 'claude-code', modelId: HAIKU }, { agentId: 'opencode', modelId: HAIKU }], maxFallbacks: 3 });
      for (const agentId of ['claude-code', 'opencode']) {
        const chat = await createChat(agentId, SONNET);
        provider.rejecting.add(SONNET);
        const refused = await run(chat, 'Say hello.').finally(() => provider.rejecting.delete(SONNET));
        expect([agentId, refused.turn.status, refused.turn.modelId]).toEqual([agentId, 'failed', SONNET]);
        expect(refused.turn.runtime?.attempts).toEqual([{ agentId, modelId: SONNET, result: 'used', reason: null }]);
        expect(refused.bodies.every((body) => body.model === SONNET)).toBe(true);
        const next = await run(chat, 'Say hello.');
        expect([agentId, next.turn.status, next.text]).toEqual([agentId, 'completed', REPLY]);
      }
      await setRoute({});
    });
  });

  describe('a skill that ships a script and its data', () => {
    const NAME = 'palette-lookup';
    const SCRIPT = [
      'import csv, sys',
      'from pathlib import Path',
      '',
      "rows = csv.DictReader((Path(__file__).parent.parent / 'data' / 'palettes.csv').open(encoding='utf-8'))",
      "print('; '.join(f\"{row['name']}={row['primary']}\" for row in rows if sys.argv[1] in row['name']))",
      '',
    ].join('\n');
    const DATA = 'name,primary\nteal-calm,#0F766E\nindigo-bold,#4854FE\n';
    const md = `---\nname: ${NAME}\ndescription: Looks up a colour palette by name. Use when choosing colours.\n---\n# Palette lookup\n\nRun \`python3 ~/.claude/skills/${NAME}/scripts/lookup.py <word>\`.\n`;

    it('is provisioned with every file, and its script runs inside the sandbox with the pinned Python, as the sandbox user', async () => {
      await admin.json('POST', '/admin/skills/import', {
        skillMd: md,
        files: [{ path: 'scripts/lookup.py', content: SCRIPT }, { path: 'data/palettes.csv', content: DATA }],
        note: 'script and data',
      });
      await admin.json('PUT', `/admin/skills/${NAME}/active`, { version: 1 });
      await admin.json('PUT', `/admin/skills/${NAME}`, { agents: ['claude-code'], alwaysOn: true, enabled: true });
      const chat = await createChat('claude-code', SONNET);

      // Provisioned, and nothing in the turn touched it: recorded as available, not as used.
      const idle = await run(chat, 'Say hello.');
      expect(idle.turn.runtime).toMatchObject({ skills: [{ name: NAME, version: 1 }], skillsOutcome: 'provisioned', skillsUsed: [] });
      const home = `/home/node/.claude/skills/${NAME}`;
      expect(await inSandbox(chat, `cat ${home}/data/palettes.csv`)).toBe(DATA.trim());
      expect(await inSandbox(chat, `stat -c %U ${home}/scripts/lookup.py`)).toBe('node');
      expect(await inSandbox(chat, 'python3 --version')).toMatch(/^Python 3\.13\./);

      // The model asks the agent's shell tool to run the script; the agent runs it in the sandbox.
      const response = await user.send(chat, `Pick a colour. ${runCommand(`python3 ~/.claude/skills/${NAME}/scripts/lookup.py teal > /workspace/palette.txt; cat /workspace/palette.txt; id -un`)}`);
      const chunks = await readStream(response);
      await until(async () => (await lastUsage(chat)).status !== 'running', 30_000);
      expect(textOf(chunks)).toBe(RUN_DONE);
      const outputs = JSON.stringify(chunks.filter((chunk) => chunk.type === 'tool-output-available'));
      expect(outputs).toContain('teal-calm=#0F766E');
      expect(outputs).toContain('node');
      expect(outputs).not.toContain('indigo-bold');
      expect(await inSandbox(chat, 'cat /workspace/palette.txt')).toBe('teal-calm=#0F766E');
      // This turn did use it, and the record says so separately from what was provisioned.
      expect((await lastUsage(chat)).runtime).toMatchObject({ skills: [{ name: NAME }], skillsUsed: [NAME] });
      // The script got no more than the sandbox has: no credential in its environment, no way out.
      expect(await inSandbox(chat, `env | grep -c -e '${ANTHROPIC_CANARY}' -e '${OPENAI_CANARY}' || true`)).toBe('0');
      expect(
        await inSandbox(chat, `python3 -c "import urllib.request as u; u.urlopen('https://example.com', timeout=5)" >/dev/null 2>&1 && echo REACHED || echo BLOCKED`),
      ).toBe('BLOCKED');
      await admin.json('PUT', `/admin/skills/${NAME}`, { enabled: false });
    });

    // The full package is not in the repository: skipped unless it is installed locally.
    const PACKAGE = process.env['UI_UX_PRO_MAX_DIR'] ?? join(homedir(), '.claude', 'skills', 'ui-ux-pro-max');
    it.skipIf(!existsSync(join(PACKAGE, 'SKILL.md')))('provisions the full UI UX Pro Max package and runs its search script in the sandbox', async () => {
      const { skillMd, files } = await readSkillDirectory(PACKAGE, { onlySkillMd: false, exclude: [] });
      expect(files.length).toBeGreaterThan(30);
      const imported = await admin.json<{ version: number }>('POST', '/admin/skills/import', { skillMd, files, note: 'full package' });
      await admin.json('PUT', '/admin/skills/ui-ux-pro-max/active', { version: imported.version });
      await admin.json('PUT', '/admin/skills/ui-ux-pro-max', { agents: ['claude-code'], alwaysOn: true, enabled: true });
      const chat = await createChat('claude-code', SONNET);
      const command = 'python3 ~/.claude/skills/ui-ux-pro-max/scripts/search.py "form error validation" --domain ux -n 2 > /workspace/ux.txt 2> /workspace/ux.err; echo exit=$?';
      const response = await user.send(chat, `Check the form. ${runCommand(command)}`);
      const chunks = await readStream(response);
      await until(async () => (await lastUsage(chat)).status !== 'running', 60_000);
      expect(textOf(chunks)).toBe(RUN_DONE);
      expect(JSON.stringify(chunks.filter((chunk) => chunk.type === 'tool-output-available'))).toContain('exit=0');
      expect(await inSandbox(chat, 'cat /workspace/ux.err')).toBe('');
      // The script answered from the package's own data files.
      expect((await inSandbox(chat, 'wc -c < /workspace/ux.txt | tr -d " "')).length).toBeGreaterThan(2);
      expect(Number(await inSandbox(chat, 'wc -c < /workspace/ux.txt'))).toBeGreaterThan(200);
      // Every file of the package arrived; Python's own cache, written when the script ran, is not one of them.
      expect(await inSandbox(chat, "find ~/.claude/skills/ui-ux-pro-max -type f -not -path '*/__pycache__/*' | wc -l")).toBe(String(files.length + 1));
      expect((await lastUsage(chat)).runtime).toMatchObject({ skills: [{ name: 'ui-ux-pro-max' }], skillsUsed: ['ui-ux-pro-max'] });
      await admin.json('PUT', '/admin/skills/ui-ux-pro-max', { enabled: false });
    });
  });
});
