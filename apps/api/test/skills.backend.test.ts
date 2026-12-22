import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AGENTS } from '../src/agents/catalog.js';
import { Sessions } from '../src/auth/principal.js';
import { hashPackage, MAX_SKILL_BYTES } from '../src/skills/skill-package.js';
import { SkillsService } from '../src/skills/skills.service.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, until } from './support/backend.js';
import { ScriptedRunner } from './support/scripted-runner.js';

const ADMIN_EMAIL = 'skills-admin@example.test';
const ADMIN_PASSWORD = 'a synthetic test password';

/** Markers that must stay where they belong: file contents and SKILL.md bodies are never listed or audited. */
const FILE_MARKER = 'canary-file-content-7f3a';
const BODY_MARKER = 'canary-body-content-91c2';

const skillMd = (name: string, body: string, description = 'How to lay out a page.'): string =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

interface VersionSummary {
  version: number;
  description: string;
  contentHash: string;
  bytes: number;
  fileCount: number;
  note: string;
  createdAt: string;
  createdBy: string | null;
}
interface Skill {
  name: string;
  enabled: boolean;
  activeVersion: number | null;
  agents: string[];
  alwaysOn: boolean;
  categories: string[];
  updatedAt: string;
  versions: VersionSummary[];
}
interface Category {
  id: string;
  label: string;
  keywords: string[];
}
interface SkillsView {
  skills: Skill[];
  categories: Category[];
  limits: { maxFiles: number; maxFileBytes: number; maxBytes: number; extensions: string[] };
  agents: Array<{ id: string; label: string }>;
}
interface Imported {
  skill: Skill;
  version: number;
}
interface Preview {
  categories: string[];
  skills: Array<{ name: string; version: number; reason: string }>;
  rejected: Array<{ name: string; version: number; reason: string }>;
}
interface AuditRow {
  action: string;
  target: string | null;
  detail: unknown;
  actor: string | null;
}

/** The category the migration seeds. The tests start from it and leave it behind as they found it. */
const DESIGN: Category = {
  id: 'interface-design',
  label: 'Interface and design',
  keywords: ['ui', 'ux', 'interface', 'design', 'frontend', 'front-end', 'css', 'layout', 'landing page', 'dashboard', 'web page', 'website', 'component', 'responsive', 'accessibility', 'typography', 'colour', 'color', 'style', 'theme'],
};

/** Every skills route, with something plausible to send. */
const ROUTES: ReadonlyArray<[method: string, path: string, body?: unknown]> = [
  ['GET', '/admin/skills'],
  ['POST', '/admin/skills/import', { skillMd: skillMd('guarded', 'Body') }],
  ['PUT', '/admin/skills/categories', { categories: [] }],
  ['POST', '/admin/skills/resolve', { agentId: 'claude-code', prompt: 'a ui' }],
  ['PUT', '/admin/skills/page-design', { enabled: true }],
  ['PUT', '/admin/skills/page-design/active', { version: 1 }],
  ['GET', '/admin/skills/page-design/versions/1'],
  ['GET', '/admin/skills/page-design/versions/1/file?path=data/palette.csv'],
];

describe('skills', () => {
  const config = testConfig();
  let api: TestApi;
  let admin: TestUser;
  let user: TestUser;
  const runner = new ScriptedRunner();

  const outcome = async (who: TestUser, method: string, path: string, body?: unknown): Promise<string> => {
    const response = await who.request(method, path, body);
    const text = await response.text();
    if (response.ok) return String(response.status);
    return `${response.status} ${(JSON.parse(text) as { code?: string }).code ?? ''}`;
  };
  const importSkill = (body: unknown): Promise<Imported> => admin.json<Imported>('POST', '/admin/skills/import', body);
  const refusedImport = (body: unknown): Promise<string> => outcome(admin, 'POST', '/admin/skills/import', body);
  const listed = async (name: string): Promise<Skill> => {
    const found = (await admin.json<SkillsView>('GET', '/admin/skills')).skills.find((skill) => skill.name === name);
    if (found === undefined) throw new Error(`${name} is not listed.`);
    return found;
  };
  const preview = (agentId: string, prompt: string): Promise<Preview> => admin.json<Preview>('POST', '/admin/skills/resolve', { agentId, prompt });
  const audited = async (action: string, target?: string): Promise<AuditRow[]> => {
    const { rows } = await api.database.query<AuditRow>(
      `select audit_log.action, audit_log.target, audit_log.detail, users.email as actor
       from audit_log left join users on users.id = audit_log.actor_id
       where audit_log.action = $1 and ($2::text is null or audit_log.target = $2) order by audit_log.id`,
      [action, target ?? null],
    );
    return rows;
  };
  const resetSkills = async (): Promise<void> => {
    // Versions go with their skill. Deleting them first would trip the active-version reference.
    await api.database.query('delete from skills');
    await api.database.query('delete from skill_categories');
    await api.database.query('insert into skill_categories (id, label, keywords) values ($1, $2, $3)', [DESIGN.id, DESIGN.label, DESIGN.keywords]);
  };

  beforeAll(async () => {
    await resetTestData(config);
    api = await startApi(config, runner);
    await resetSkills();
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const signedIn = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
    if (signedIn === undefined) throw new Error('The administrator could not sign in.');
    admin = signedIn;
    user = await TestUser.signIn(api.url);
  });

  afterAll(async () => {
    // Other test files start from no skills and the category the migration seeds.
    await resetSkills();
    await api.close();
  });

  it('answers 401 without a session and 403 to a regular user on every route, and stores nothing for either', async () => {
    for (const [method, path, body] of ROUTES) {
      const response = await fetch(`${api.url}/api${path}`, {
        method,
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      });
      await response.text();
      expect(`${method} ${path} ${response.status}`).toBe(`${method} ${path} 401`);
      const asUser = await user.request(method, path, body);
      await asUser.text();
      expect(`${method} ${path} ${asUser.status}`).toBe(`${method} ${path} 403`);
    }
    expect((await api.database.query('select 1 from skills')).rowCount).toBe(0);
    expect((await api.database.query('select 1 from skill_categories')).rowCount).toBe(1);
  });

  it('starts with no skills, the categories, the limits and the agents a skill can be given to', async () => {
    const view = await admin.json<SkillsView>('GET', '/admin/skills');
    expect(view.skills).toEqual([]);
    expect(view.categories).toEqual([DESIGN]);
    expect(view.limits).toMatchObject({ maxFiles: 64, maxFileBytes: 1_048_576, maxBytes: 4_194_304 });
    expect(view.limits.extensions).toContain('.md');
    expect(view.agents.map((agent) => agent.id).sort()).toEqual(Object.keys(AGENTS).sort());
    expect(view.agents.map((agent) => agent.id)).toEqual(expect.arrayContaining(['claude-code', 'opencode']));
  });

  it('imports a skill as version 1: listed, disabled, not active, given to nobody', async () => {
    const palette = `name,hex\n${FILE_MARKER},#fff\n`;
    const body = {
      skillMd: skillMd('page-design', `# Page design\n\n${BODY_MARKER}`),
      files: [
        { path: 'scripts/search.py', content: 'print("never run here")\n' },
        { path: 'data/palette.csv', content: palette, sha256: sha256(palette) },
      ],
      note: '  first import ',
    };
    const response = await admin.request('POST', '/admin/skills/import', body);
    expect(response.status).toBe(201);
    const imported = (await response.json()) as Imported;
    expect(imported.version).toBe(1);
    expect(imported.skill).toMatchObject({ name: 'page-design', enabled: false, activeVersion: null, alwaysOn: false, categories: [] });
    expect([...imported.skill.agents].sort()).toEqual(Object.keys(AGENTS).sort());
    expect(imported.skill.versions).toHaveLength(1);
    expect(imported.skill.versions[0]).toMatchObject({ version: 1, description: 'How to lay out a page.', fileCount: 2, note: 'first import', createdBy: ADMIN_EMAIL });
    expect(imported.skill.versions[0]?.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(imported.skill.versions[0]?.bytes).toBe(Buffer.byteLength(body.skillMd) + Buffer.byteLength(body.files[0]?.content ?? '') + Buffer.byteLength(palette));

    expect(await listed('page-design')).toEqual(imported.skill);
    expect((await preview('claude-code', 'Design a landing page')).skills).toEqual([]);

    const records = await audited('skill_version_imported', 'page-design@1');
    expect(records).toEqual([
      { action: 'skill_version_imported', target: 'page-design@1', actor: ADMIN_EMAIL, detail: { contentHash: imported.skill.versions[0]?.contentHash, bytes: imported.skill.versions[0]?.bytes, files: 2 } },
    ]);
  });

  it('shows a version and its files one at a time, and answers 404 for what does not exist', async () => {
    const detail = await admin.json<{ name: string; version: number; content: string; files: Array<{ path: string; bytes: number; sha256: string }> }>(
      'GET', '/admin/skills/page-design/versions/1');
    expect(detail).toMatchObject({ name: 'page-design', version: 1, note: 'first import' });
    expect(detail.content).toContain(BODY_MARKER);
    expect(detail.files.map((file) => file.path)).toEqual(['data/palette.csv', 'scripts/search.py']);
    expect(JSON.stringify(detail)).not.toContain(FILE_MARKER);

    const file = await admin.json<{ path: string; content: string }>('GET', '/admin/skills/page-design/versions/1/file?path=data/palette.csv');
    expect(file.path).toBe('data/palette.csv');
    expect(file.content).toContain(FILE_MARKER);

    expect(await outcome(admin, 'GET', '/admin/skills/page-design/versions/1/file?path=data/other.csv')).toBe('404 skill_file_not_found');
    expect(await outcome(admin, 'GET', '/admin/skills/page-design/versions/1/file?path=../../etc/passwd')).toBe('404 skill_file_not_found');
    expect(await outcome(admin, 'GET', '/admin/skills/page-design/versions/1/file')).toBe('400 invalid_input');
    expect(await outcome(admin, 'GET', '/admin/skills/page-design/versions/9')).toBe('404 skill_version_not_found');
    expect(await outcome(admin, 'GET', '/admin/skills/page-design/versions/0')).toBe('404 skill_version_not_found');
    expect(await outcome(admin, 'GET', '/admin/skills/page-design/versions/one')).toBe('404 skill_version_not_found');
    expect(await outcome(admin, 'GET', '/admin/skills/page-design/versions/99999999999999999999')).toBe('404 skill_version_not_found');
    expect(await outcome(admin, 'GET', '/admin/skills/no-such-skill/versions/1')).toBe('404 skill_not_found');
    expect(await outcome(admin, 'GET', '/admin/skills/Not%20A%20Name/versions/1')).toBe('404 skill_not_found');
  });

  it('refuses the same content again and stores changed content as version 2 without activating it', async () => {
    const palette = `name,hex\n${FILE_MARKER},#fff\n`;
    const same = {
      skillMd: skillMd('page-design', `# Page design\n\n${BODY_MARKER}`),
      // Another order and another note: still the same content.
      files: [{ path: 'data/palette.csv', content: palette }, { path: 'scripts/search.py', content: 'print("never run here")\n' }],
      note: 'again',
    };
    expect(await refusedImport(same)).toBe('409 skill_unchanged');
    expect((await listed('page-design')).versions).toHaveLength(1);

    const second = await importSkill({ ...same, skillMd: skillMd('page-design', `# Page design\n\n${BODY_MARKER}\n\nSecond edition.`) });
    expect(second.version).toBe(2);
    expect(second.skill.versions.map((version) => version.version)).toEqual([2, 1]);
    expect(second.skill.versions[0]?.contentHash).not.toBe(second.skill.versions[1]?.contentHash);
    expect(second.skill).toMatchObject({ enabled: false, activeVersion: null });
  });

  it('will not enable a skill that has no active version', async () => {
    expect(await outcome(admin, 'PUT', '/admin/skills/page-design', { enabled: true })).toBe('409 skill_no_active_version');
    expect((await listed('page-design')).enabled).toBe(false);
    expect(await audited('skill_enabled', 'page-design')).toEqual([]);
  });

  it('activates a version, enables the skill, and gives it only where the rules say', async () => {
    expect(await outcome(admin, 'PUT', '/admin/skills/page-design/active', { version: 7 })).toBe('404 skill_version_not_found');
    expect(await outcome(admin, 'PUT', '/admin/skills/no-such-skill/active', { version: 1 })).toBe('404 skill_not_found');
    expect(await outcome(admin, 'PUT', '/admin/skills/page-design/active', { version: '1' })).toBe('400 invalid_input');
    expect(await outcome(admin, 'PUT', '/admin/skills/page-design/active', { version: 0 })).toBe('400 invalid_input');

    expect(await admin.json<Skill>('PUT', '/admin/skills/page-design/active', { version: 1 })).toMatchObject({ activeVersion: 1, enabled: false });
    // Active but not enabled: still given to nobody.
    expect((await preview('claude-code', 'Design a landing page')).skills).toEqual([]);

    const enabled = await admin.json<Skill>('PUT', '/admin/skills/page-design', { enabled: true, categories: ['interface-design'] });
    expect(enabled).toMatchObject({ enabled: true, activeVersion: 1, categories: ['interface-design'], alwaysOn: false });

    expect(await preview('claude-code', 'Build a LANDING  page for the launch')).toEqual({
      categories: ['interface-design'],
      skills: [{ name: 'page-design', version: 1, reason: 'category:interface-design' }],
      rejected: [],
    });
    expect((await preview('opencode', 'Improve the UI')).skills).toEqual([{ name: 'page-design', version: 1, reason: 'category:interface-design' }]);
    // "ui" inside other words is not the keyword.
    expect(await preview('claude-code', 'Quickly build the parser')).toEqual({ categories: [], skills: [], rejected: [] });

    expect(await audited('skill_version_activated', 'page-design@1')).toMatchObject([{ actor: ADMIN_EMAIL, detail: { from: null, to: 1 } }]);
    expect(await audited('skill_enabled', 'page-design')).toHaveLength(1);
    expect(await audited('skill_rules_changed', 'page-design')).toMatchObject([
      { detail: { alwaysOn: false, categories: ['interface-design'] } },
    ]);
  });

  it('gives a skill to compatible agents only, and to every turn when it is always on', async () => {
    await admin.json<Skill>('PUT', '/admin/skills/page-design', { agents: ['opencode'] });
    expect((await preview('claude-code', 'Improve the UI')).skills).toEqual([]);
    expect((await preview('opencode', 'Improve the UI')).skills).toHaveLength(1);

    await admin.json<Skill>('PUT', '/admin/skills/page-design', { agents: ['claude-code', 'opencode'], alwaysOn: true });
    expect((await preview('claude-code', 'Quickly build the parser')).skills).toEqual([{ name: 'page-design', version: 1, reason: 'always' }]);
    await admin.json<Skill>('PUT', '/admin/skills/page-design', { alwaysOn: false });
    expect((await preview('claude-code', 'Quickly build the parser')).skills).toEqual([]);

    expect(await outcome(admin, 'POST', '/admin/skills/resolve', { agentId: 'no-such-agent', prompt: 'a ui' })).toBe('422 invalid_input');
    expect(await outcome(admin, 'POST', '/admin/skills/resolve', { agentId: 'claude-code', prompt: 'x'.repeat(8001) })).toBe('400 invalid_input');
    expect(await outcome(admin, 'POST', '/admin/skills/resolve', { agentId: 'claude-code' })).toBe('400 invalid_input');
  });

  it('validates a change of rules and changes nothing when it refuses', async () => {
    const before = await listed('page-design');
    expect(await outcome(admin, 'PUT', '/admin/skills/page-design', { agents: ['claude-code', 'made-up-agent'] })).toBe('422 invalid_input');
    expect(await outcome(admin, 'PUT', '/admin/skills/page-design', { categories: ['no-such-category'] })).toBe('422 invalid_input');
    expect(await outcome(admin, 'PUT', '/admin/skills/page-design', { enabled: 'yes' })).toBe('400 invalid_input');
    expect(await outcome(admin, 'PUT', '/admin/skills/page-design', { agents: 'claude-code' })).toBe('400 invalid_input');
    expect(await outcome(admin, 'PUT', '/admin/skills/no-such-skill', { enabled: false })).toBe('404 skill_not_found');
    expect(await outcome(admin, 'PUT', '/admin/skills/Not%20A%20Name', { enabled: false })).toBe('404 skill_not_found');
    expect(await listed('page-design')).toEqual(before);

    // Saying what is already so changes nothing and records nothing.
    const records = (await audited('skill_rules_changed', 'page-design')).length;
    expect(await admin.json<Skill>('PUT', '/admin/skills/page-design', { enabled: true, alwaysOn: false, agents: ['opencode', 'claude-code'] })).toEqual(before);
    expect(await audited('skill_rules_changed', 'page-design')).toHaveLength(records);
    // Nothing a request sends can name a version's content or reach past the rules.
    await admin.json<Skill>('PUT', '/admin/skills/page-design', { activeVersion: 2, name: 'renamed', versions: [] });
    expect(await listed('page-design')).toEqual(before);
  });

  it('moves to version 2 and rolls back to version 1, and agents always get the active one', async () => {
    expect(await admin.json<Skill>('PUT', '/admin/skills/page-design/active', { version: 2 })).toMatchObject({ activeVersion: 2, enabled: true });
    expect((await preview('claude-code', 'Improve the UI')).skills).toEqual([{ name: 'page-design', version: 2, reason: 'category:interface-design' }]);

    expect(await admin.json<Skill>('PUT', '/admin/skills/page-design/active', { version: 1 })).toMatchObject({ activeVersion: 1, enabled: true });
    expect((await preview('claude-code', 'Improve the UI')).skills).toEqual([{ name: 'page-design', version: 1, reason: 'category:interface-design' }]);
    // Both versions are still there, unchanged.
    expect((await listed('page-design')).versions.map((version) => version.version)).toEqual([2, 1]);

    const moves = [...(await audited('skill_version_activated', 'page-design@1')), ...(await audited('skill_version_activated', 'page-design@2'))];
    expect(moves.map((row) => row.detail)).toEqual([{ from: null, to: 1 }, { from: 2, to: 1 }, { from: 1, to: 2 }]);
  });

  it('hands the turn lifecycle the active version with its files, and keeps a skill for the rest of a chat', async () => {
    const skills = api.app.get(SkillsService);
    const given = await skills.resolveForTurn({ agentId: 'claude-code', prompt: 'Improve the UI', chatId: undefined });
    expect(given.rejected).toEqual([]);
    expect(given.skills).toHaveLength(1);
    expect(given.skills[0]).toMatchObject({ name: 'page-design', version: 1, description: 'How to lay out a page.', reason: 'category:interface-design' });
    expect(given.skills[0]?.content).toContain(BODY_MARKER);
    expect(given.skills[0]?.files.map((file) => file.path)).toEqual(['data/palette.csv', 'scripts/search.py']);
    expect(given.skills[0]?.contentHash).toBe((await listed('page-design')).versions.find((version) => version.version === 1)?.contentHash);

    // A chat whose earlier turn had the skill keeps it when a later message names no keyword.
    const chat = await user.createChat();
    await readStream(await user.send(chat.id, 'hello'));
    // The turn has to be over before its record is rewritten below, or its own ending could write over that.
    await until(async () => (await api.database.query(`select 1 from turns where chat_id = $1 and status in ('running', 'awaiting_answer')`, [chat.id])).rowCount === 0);
    const plain = { agentId: 'claude-code', prompt: 'and now rename the file', chatId: chat.id };
    await api.database.query(`update turns set runtime = '{"skills": []}'::jsonb where chat_id = $1`, [chat.id]);
    expect((await skills.resolveForTurn(plain)).skills).toEqual([]);
    await api.database.query(
      `update turns set runtime = $2::jsonb where chat_id = $1`,
      [chat.id, JSON.stringify({ skills: [{ name: 'page-design', version: 2, contentHash: 'x', reason: 'category:interface-design' }] })],
    );
    const kept = await skills.resolveForTurn(plain);
    // The version active now, not the one the earlier turn had.
    expect(kept.skills.map(({ name, version, reason }) => ({ name, version, reason }))).toEqual([{ name: 'page-design', version: 1, reason: 'earlier_turn' }]);
    // Another chat, and an id that is not one, get nothing from it.
    expect((await skills.resolveForTurn({ ...plain, chatId: (await user.createChat()).id })).skills).toEqual([]);
    expect((await skills.resolveForTurn({ ...plain, chatId: 'not-a-chat' })).skills).toEqual([]);
    expect((await skills.resolveForTurn({ ...plain, agentId: 'no-such-agent' })).skills).toEqual([]);
  });

  it('holds back a version whose stored content no longer has its hash', async () => {
    const skills = api.app.get(SkillsService);
    const original = await api.database.query<{ files: unknown }>(`select files from skill_versions where skill_name = 'page-design' and version = 1`);
    // Content changed behind the application's back, with the per-file hash beside it left as it was.
    await api.database.query(
      `update skill_versions set files = jsonb_set(files, '{0,content}', '"name,hex\\nchanged,#000\\n"') where skill_name = 'page-design' and version = 1`,
    );
    const given = await skills.resolveForTurn({ agentId: 'claude-code', prompt: 'Improve the UI', chatId: undefined });
    expect(given).toEqual({ skills: [], rejected: [{ name: 'page-design', version: 1, reason: 'hash_mismatch' }] });
    expect(await preview('claude-code', 'Improve the UI')).toMatchObject({ skills: [], rejected: [{ name: 'page-design', version: 1, reason: 'hash_mismatch' }] });

    await api.database.query(`update skill_versions set files = $1::jsonb where skill_name = 'page-design' and version = 1`, [JSON.stringify(original.rows[0]?.files)]);
    expect((await skills.resolveForTurn({ agentId: 'claude-code', prompt: 'Improve the UI', chatId: undefined })).skills).toHaveLength(1);
  });

  it('stops giving a skill as soon as it is disabled, and gives it again when enabled', async () => {
    expect(await admin.json<Skill>('PUT', '/admin/skills/page-design', { enabled: false })).toMatchObject({ enabled: false, activeVersion: 1 });
    expect((await preview('claude-code', 'Improve the UI')).skills).toEqual([]);
    expect((await api.app.get(SkillsService).resolveForTurn({ agentId: 'claude-code', prompt: 'Improve the UI', chatId: undefined })).skills).toEqual([]);
    expect(await audited('skill_disabled', 'page-design')).toMatchObject([{ actor: ADMIN_EMAIL }]);

    await admin.json<Skill>('PUT', '/admin/skills/page-design', { enabled: true });
    expect((await preview('claude-code', 'Improve the UI')).skills).toHaveLength(1);
    expect(await audited('skill_enabled', 'page-design')).toHaveLength(2);
  });

  it('replaces the categories, keeps one that a skill uses, and tidies keywords', async () => {
    const docs = { id: 'documentation', label: ' Documentation ', keywords: [' README ', 'docs', 'readme'] };
    expect(await outcome(admin, 'PUT', '/admin/skills/categories', { categories: [docs] })).toBe('409 category_in_use');
    expect((await admin.json<SkillsView>('GET', '/admin/skills')).categories).toEqual([DESIGN]);

    const saved = await admin.json<Category[]>('PUT', '/admin/skills/categories', { categories: [{ ...DESIGN, keywords: [...DESIGN.keywords, 'wireframe'] }, docs] });
    expect(saved).toEqual([
      { id: 'documentation', label: 'Documentation', keywords: ['readme', 'docs'] },
      { id: 'interface-design', label: DESIGN.label, keywords: [...DESIGN.keywords, 'wireframe'] },
    ]);
    expect((await preview('claude-code', 'A wireframe, and update the README')).categories).toEqual(['documentation', 'interface-design']);
    expect(await audited('skill_categories_changed')).toHaveLength(1);

    for (const categories of [
      [{ id: 'Bad Id', label: 'x', keywords: [] }],
      [{ id: 'a', label: '', keywords: [] }],
      [{ id: 'a', label: 'x', keywords: [''] }],
      [{ id: 'a', label: 'x', keywords: ['k'.repeat(41)] }],
      [{ id: 'a', label: 'x', keywords: Array.from({ length: 41 }, (_, index) => `k${index}`) }],
      [{ id: 'a', label: 'x', keywords: [] }, { id: 'a', label: 'y', keywords: [] }],
      Array.from({ length: 21 }, (_, index) => ({ id: `c${index}`, label: 'x', keywords: [] })),
    ]) {
      expect(await outcome(admin, 'PUT', '/admin/skills/categories', { categories })).toBe('422 invalid_input');
    }
    expect(await outcome(admin, 'PUT', '/admin/skills/categories', { categories: 'none' })).toBe('400 invalid_input');
    expect(await outcome(admin, 'PUT', '/admin/skills/categories', {})).toBe('400 invalid_input');
    expect((await admin.json<SkillsView>('GET', '/admin/skills')).categories).toEqual(saved);

    // Once no skill uses it, it can go.
    await admin.json<Skill>('PUT', '/admin/skills/page-design', { categories: ['documentation'] });
    expect(await admin.json<Category[]>('PUT', '/admin/skills/categories', { categories: [docs] })).toHaveLength(1);
    await admin.json<Category[]>('PUT', '/admin/skills/categories', { categories: [DESIGN, docs] });
    await admin.json<Skill>('PUT', '/admin/skills/page-design', { categories: ['interface-design'] });
  });

  it('refuses a package that breaks a rule, with the code of that rule, and stores nothing of it', async () => {
    const good = skillMd('refused-skill', 'Body');
    const file = (path: string, content = 'x', hash?: string): { path: string; content: string; sha256?: string } =>
      ({ path, content, ...(hash === undefined ? {} : { sha256: hash }) });
    const cases: ReadonlyArray<[expected: string, body: unknown]> = [
      ['422 skill_md_invalid', { skillMd: '# No front matter' }],
      ['422 skill_md_invalid', { skillMd: skillMd('Not A Name', 'Body') }],
      ['422 skill_md_invalid', { skillMd: skillMd('../escape', 'Body') }],
      ['422 skill_md_invalid', { skillMd: '---\nname: refused-skill\ndescription: d\n---\n' }],
      ['422 skill_path_invalid', { skillMd: good, files: [file('../x.md')] }],
      ['422 skill_path_invalid', { skillMd: good, files: [file('a/../b.md')] }],
      ['422 skill_path_invalid', { skillMd: good, files: [file('/etc/passwd.txt')] }],
      ['422 skill_path_invalid', { skillMd: good, files: [file('a\\b.md')] }],
      ['422 skill_path_invalid', { skillMd: good, files: [file('C:/x.md')] }],
      ['422 skill_path_invalid', { skillMd: good, files: [file('.env.txt')] }],
      ['422 skill_path_invalid', { skillMd: good, files: [file('a\u0000.md')] }],
      ['422 skill_path_invalid', { skillMd: good, files: [file('skill.md')] }],
      ['422 skill_file_type', { skillMd: good, files: [file('run.exe')] }],
      ['422 skill_file_type', { skillMd: good, files: [file('archive.zip')] }],
      ['422 skill_not_text', { skillMd: good, files: [file('a.md', 'before\u0000after')] }],
      ['422 skill_not_text', { skillMd: good, files: [file('a.md', 'PNG\uFFFD\uFFFD')] }],
      ['422 skill_hash_mismatch', { skillMd: good, files: [file('a.md', 'x', sha256('y'))] }],
      ['422 skill_duplicate_path', { skillMd: good, files: [file('Docs/a.md'), file('docs/A.md')] }],
      ['422 skill_too_many_files', { skillMd: good, files: Array.from({ length: 65 }, (_, index) => file(`f${index}.md`)) }],
      ['400 invalid_input', {}],
      ['400 invalid_input', { skillMd: 7 }],
      ['400 invalid_input', { skillMd: good, files: 'a.md' }],
      ['400 invalid_input', { skillMd: good, files: [{ path: 'a.md' }] }],
      ['400 invalid_input', { skillMd: good, note: 'n'.repeat(201) }],
    ];
    for (const [expected, body] of cases) expect(await refusedImport(body)).toBe(expected);

    expect((await admin.json<SkillsView>('GET', '/admin/skills')).skills.map((skill) => skill.name)).toEqual(['page-design']);
    expect(await audited('skill_version_imported', 'refused-skill@1')).toEqual([]);
  });

  it('keeps skills apart: each has its own versions, switch and rules', async () => {
    const other = await importSkill({ skillMd: skillMd('api-notes', 'Notes about the API.', 'Notes.') });
    expect(other).toMatchObject({ version: 1, skill: { name: 'api-notes', enabled: false, activeVersion: null } });
    await admin.json<Skill>('PUT', '/admin/skills/api-notes/active', { version: 1 });
    await admin.json<Skill>('PUT', '/admin/skills/api-notes', { enabled: true, alwaysOn: true, agents: ['opencode'] });

    expect((await admin.json<SkillsView>('GET', '/admin/skills')).skills.map((skill) => skill.name)).toEqual(['api-notes', 'page-design']);
    // In name order, each for its own reason.
    expect((await preview('opencode', 'Improve the UI')).skills).toEqual([
      { name: 'api-notes', version: 1, reason: 'always' },
      { name: 'page-design', version: 1, reason: 'category:interface-design' },
    ]);
    expect((await preview('claude-code', 'Improve the UI')).skills).toEqual([{ name: 'page-design', version: 1, reason: 'category:interface-design' }]);
    expect(await listed('page-design')).toMatchObject({ activeVersion: 1, alwaysOn: false });
  });

  it('never puts the contents of a skill in the list or in the audit log', async () => {
    const list = JSON.stringify(await admin.json('GET', '/admin/skills'));
    expect(list).not.toContain(FILE_MARKER);
    expect(list).not.toContain(BODY_MARKER);
    expect(list).not.toContain('never run here');

    const audit = JSON.stringify((await api.database.query(`select action, target, detail from audit_log where action like 'skill_%'`)).rows);
    expect(audit).toContain('skill_version_imported');
    expect(audit).not.toContain(FILE_MARKER);
    expect(audit).not.toContain(BODY_MARKER);
    expect(audit).not.toContain('never run here');
    expect(JSON.stringify(await admin.json('GET', '/admin/audit'))).not.toContain(FILE_MARKER);
    expect(api.logs.join('\n')).not.toContain(FILE_MARKER);
  });

  it('takes a skill up to the size it advertises over HTTP, and refuses a larger body before reading all of it', async () => {
    const big = 'x'.repeat(200 * 1024);
    const files = ['a', 'b', 'c', 'd'].map((name) => ({ path: `reference/${name}.md`, content: big }));
    const imported = await admin.request('POST', '/admin/skills/import', { skillMd: skillMd('large-skill', 'Body.'), files, note: '' });
    expect(imported.status).toBe(201);
    expect((await listed('large-skill')).versions[0]?.bytes).toBeGreaterThan(800 * 1024);

    // Within what the route reads, and refused by the package check: a SKILL.md beyond the size of one file.
    const oversized = await admin.request('POST', '/admin/skills/import', { skillMd: skillMd('huge-skill', 'y'.repeat(3 * 1024 * 1024)), files: [], note: '' });
    expect([oversized.status, ((await oversized.json()) as { code: string }).code]).toEqual([422, 'skill_too_large']);
    // Beyond what the route reads at all: twice the largest skill.
    const tooLarge = await admin.request('POST', '/admin/skills/import', { skillMd: skillMd('huge-skill', 'y'.repeat(9 * 1024 * 1024)), files: [], note: '' });
    expect([tooLarge.status, ((await tooLarge.json()) as { code: string }).code]).toEqual([413, 'skill_too_large']);
    // A regular user's large body is refused for who they are, and nothing of it is stored.
    expect((await user.request('POST', '/admin/skills/import', { skillMd: skillMd('user-skill', 'Body.'), files, note: '' })).status).toBe(403);
    const reserved = await admin.request('POST', '/admin/skills/import', { skillMd: skillMd('categories', 'Body.'), files: [], note: '' });
    expect([reserved.status, ((await reserved.json()) as { code: string }).code]).toEqual([422, 'skill_md_invalid']);
    expect((await admin.json<SkillsView>('GET', '/admin/skills')).skills.map((skill) => skill.name)).not.toEqual(expect.arrayContaining(['huge-skill', 'user-skill', 'categories']));
  });

  it('answers an upload it will not take before the body is sent, and closes the connection without waiting for it', async () => {
    // The largest body the route reads, announced and then held back: the headers and a first few bytes are all that is sent.
    const announced = 2 * MAX_SKILL_BYTES;
    const firstBytes = '{"skillMd":"';
    const heldBack = (cookie?: string): Promise<{ status: number; code: string; sent: number; closedByServer: boolean }> =>
      new Promise((resolve, reject) => {
        const target = new URL(`${api.url}/api/admin/skills/import`);
        const upload = httpRequest({
          host: target.hostname,
          port: target.port,
          path: target.pathname,
          method: 'POST',
          agent: false,
          headers: { 'content-type': 'application/json', 'content-length': String(announced), ...(cookie === undefined ? {} : { cookie }) },
        });
        const timer = setTimeout(() => {
          upload.destroy();
          reject(new Error('No answer and no close while the body was held back.'));
        }, 8000);
        let answer: { status: number; code: string } | undefined;
        // The server ends the connection under an unfinished upload, which the client reports as an error.
        upload.on('error', () => undefined);
        upload.on('response', (response) => {
          let text = '';
          response.setEncoding('utf8');
          response.on('data', (part: string) => (text += part));
          response.on('end', () => {
            answer = { status: response.statusCode ?? 0, code: (JSON.parse(text) as { code: string }).code };
          });
        });
        upload.on('close', () => {
          clearTimeout(timer);
          if (answer === undefined) reject(new Error('The connection closed without an answer.'));
          // Nothing on this side closed it: the test only ever destroys the request when it gives up.
          else resolve({ ...answer, sent: Buffer.byteLength(firstBytes), closedByServer: true });
        });
        upload.write(firstBytes);
      });

    expect(announced).toBeGreaterThanOrEqual(8 * 1024 * 1024);
    expect(await heldBack()).toEqual({ status: 401, code: 'not_signed_in', sent: firstBytes.length, closedByServer: true });
    expect(await heldBack('incorta_session=not-a-session')).toMatchObject({ status: 401, code: 'not_signed_in' });

    // A regular user with a session of their own, made the way the test users are.
    const token = randomBytes(32).toString('base64url');
    const created = await api.database.query<{ id: string }>(
      `insert into users (role, email, password_hash) values ('user', $1, 'no-password') returning id`, [`user-${randomUUID()}@example.test`]);
    await api.database.query(`insert into auth_sessions (token_hash, user_id, expires_at) values ($1, $2, now() + interval '12 hours')`, [
      createHash('sha256').update(token).digest(), created.rows[0]?.id]);
    expect(await heldBack(`incorta_session=${token}`)).toMatchObject({ status: 403, code: 'admin_required' });
    // Signed out, the same cookie is nobody's again.
    await api.database.query('delete from auth_sessions where user_id = $1', [created.rows[0]?.id]);
    expect(await heldBack(`incorta_session=${token}`)).toMatchObject({ status: 401, code: 'not_signed_in' });

    // An administrator's body is still read: a small import is stored, whatever the case of the path.
    const kept = await admin.request('POST', '/admin/skills/IMPORT', { skillMd: skillMd('after-refusals', 'Body.'), files: [], note: '' });
    expect(kept.status).toBe(201);
    // From another origin even an administrator is refused, as on every other route.
    const foreign = await admin.request('POST', '/admin/skills/import', { skillMd: skillMd('foreign-origin', 'Body.'), files: [], note: '' }, { origin: 'https://elsewhere.example' });
    expect([foreign.status, ((await foreign.json()) as { code: string }).code]).toEqual([403, 'origin_not_allowed']);
    expect((await admin.json<SkillsView>('GET', '/admin/skills')).skills.map((skill) => skill.name)).not.toContain('foreign-origin');
  });

  it('keeps the small limit of every other route for a body nobody signed in for', async () => {
    const large = JSON.stringify({ email: 'nobody@example.test', password: 'p'.repeat(300 * 1024) });
    for (const path of ['/session/sign-in', '/admin/skills/resolve', '/admin/skills/import/extra']) {
      const response = await fetch(`${api.url}/api${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: large });
      expect(`${path} ${response.status} ${await response.text()}`).toBe(`${path} 413 {"code":"request_too_large","message":"The request is larger than is allowed."}`);
    }
  });

  describe('a skill the size of a real data package', () => {
    const NAME = 'design-data';
    /** Lines of a data file that differ from each other, with quotes, commas and letters beyond ASCII, up to a size in bytes. */
    const dataFile = (seed: string, bytes: number): string => {
      const lines: string[] = ['id,name,notes'];
      let size = lines[0]?.length ?? 0;
      for (let row = 0; size < bytes; row += 1) {
        const line = `${row},"${seed} ${row}","Größe, naïve café — ${sha256(`${seed}:${row}`)}"`;
        lines.push(line);
        size += Buffer.byteLength(line) + 1;
      }
      return `${lines.join('\n')}\n`;
    };
    // 35 files: two near the per-file limit, three of several hundred KiB, scripts and many small tables. About 3.2 MiB.
    const files = [
      { path: 'data/icons-upstream.json', content: JSON.stringify({ rows: dataFile('icon', 780 * 1024) }) },
      { path: 'data/fonts.csv', content: dataFile('font', 720 * 1024) },
      { path: 'data/licences.json', content: JSON.stringify({ rows: dataFile('licence', 420 * 1024) }) },
      { path: 'data/styles.csv', content: dataFile('style', 300 * 1024) },
      { path: 'data/products.csv', content: dataFile('product', 300 * 1024) },
      { path: 'scripts/search.py', content: `# ${FILE_MARKER}\nprint("never run on the host")\n` },
      { path: 'scripts/core.py', content: `# core\n${'x = 1\n'.repeat(6000)}` },
      ...Array.from({ length: 28 }, (_, index) => ({ path: `data/stacks/stack-${String(index).padStart(2, '0')}.csv`, content: dataFile(`stack${index}`, 24 * 1024) })),
    ];
    const body = { skillMd: skillMd(NAME, '# Design data\n\nRun scripts/search.py.', 'Design reference data.'), files, note: 'realistic size' };
    const bytes = Buffer.byteLength(body.skillMd) + files.reduce((sum, file) => sum + Buffer.byteLength(file.content), 0);
    const large = { agentId: 'claude-code', prompt: 'Improve the UI', chatId: undefined };

    it('is imported whole, with every file under its own hash', async () => {
      expect(bytes).toBeGreaterThan(3 * 1024 * 1024);
      expect(bytes).toBeLessThan(4 * 1024 * 1024);
      const imported = await importSkill(body);
      expect(imported.version).toBe(1);
      expect(imported.skill.versions[0]).toMatchObject({ version: 1, bytes, fileCount: files.length, note: 'realistic size' });

      const detail = await admin.json<{ contentHash: string; content: string; bytes: number; files: Array<{ path: string; bytes: number; sha256: string }> }>(
        'GET', `/admin/skills/${NAME}/versions/1`);
      const sorted = [...files].sort((left, right) => (left.path < right.path ? -1 : 1));
      expect(detail.files).toEqual(sorted.map((file) => ({ path: file.path, bytes: Buffer.byteLength(file.content), sha256: sha256(file.content) })));
      // The version's hash is the documented one over exactly what was sent.
      expect(detail.contentHash).toBe(hashPackage({ name: NAME, description: 'Design reference data.', body: detail.content, files }));
      expect(detail.contentHash).toBe(imported.skill.versions[0]?.contentHash);
      expect(await audited('skill_version_imported', `${NAME}@1`)).toMatchObject([{ detail: { contentHash: detail.contentHash, bytes, files: files.length } }]);
    });

    it('is listed and shown without its file contents, and gives up one file at a time', async () => {
      const list = await admin.request('GET', '/admin/skills');
      const listText = await list.text();
      expect(listText.length).toBeLessThan(20_000);
      expect(listText).not.toContain('Größe');

      const detail = await admin.request('GET', `/admin/skills/${NAME}/versions/1`);
      const detailText = await detail.text();
      // Paths, sizes and hashes of 35 files and a short SKILL.md: kilobytes, not megabytes.
      expect(detailText.length).toBeLessThan(20_000);
      expect(detailText).not.toContain('Größe');
      expect(detailText).not.toContain(FILE_MARKER);

      const largest = files[0];
      const one = await admin.json<{ path: string; content: string }>('GET', `/admin/skills/${NAME}/versions/1/file?path=${largest?.path ?? ''}`);
      expect(sha256(one.content)).toBe(sha256(largest?.content ?? ''));
      expect(await outcome(admin, 'GET', `/admin/skills/${NAME}/versions/1/file?path=data/none.csv`)).toBe('404 skill_file_not_found');
      expect(await outcome(admin, 'GET', `/admin/skills/${NAME}/versions/2/file?path=data/fonts.csv`)).toBe('404 skill_version_not_found');
    });

    it('refuses one file over the per-file limit, a package over the total, and too many files, each with its code, and stores none of them', async () => {
      const over = { path: 'data/over.csv', content: 'a'.repeat(1_048_577) };
      expect(await refusedImport({ ...body, skillMd: skillMd('over-file', 'Body.'), files: [over] })).toBe('422 skill_too_large');
      // Every file within its own limit, 4.2 MiB together.
      const heavy = Array.from({ length: 5 }, (_, index) => ({ path: `data/part-${index}.csv`, content: 'a'.repeat(880 * 1024) }));
      expect(await refusedImport({ skillMd: skillMd('over-total', 'Body.'), files: heavy, note: '' })).toBe('422 skill_too_large');
      expect(await refusedImport({ skillMd: skillMd('over-count', 'Body.'), files: Array.from({ length: 65 }, (_, index) => ({ path: `f${index}.md`, content: 'x' })), note: '' })).toBe('422 skill_too_many_files');
      expect(await refusedImport({ skillMd: skillMd('with-cache', 'Body.'), files: [{ path: 'scripts/__pycache__/core.cpython-313.pyc', content: 'x' }], note: '' })).toBe('422 skill_file_type');
      const names = (await admin.json<SkillsView>('GET', '/admin/skills')).skills.map((skill) => skill.name);
      expect(names).not.toEqual(expect.arrayContaining(['over-file', 'over-total', 'over-count', 'with-cache']));
    });

    it('reaches the agent of a turn complete, and is held back whole when one stored byte changes', async () => {
      await admin.json<Skill>('PUT', `/admin/skills/${NAME}/active`, { version: 1 });
      await admin.json<Skill>('PUT', `/admin/skills/${NAME}`, { enabled: true, alwaysOn: true, agents: ['claude-code'] });

      const chat = await user.createChat();
      const before = runner.runs.length;
      await readStream(await user.send(chat.id, 'hello'));
      await until(async () => (await api.database.query(`select 1 from turns where chat_id = $1 and status in ('running', 'awaiting_answer')`, [chat.id])).rowCount === 0);
      expect(runner.runs.length).toBe(before + 1);
      const given = runner.runs[before]?.runtime.skills.find((skill) => skill.name === NAME);
      expect(given).toMatchObject({ name: NAME, version: 1, description: 'Design reference data.' });
      expect(given?.files).toHaveLength(files.length);
      for (const file of files) expect(sha256(given?.files.find((candidate) => candidate.path === file.path)?.content ?? '')).toBe(sha256(file.content));

      // The turn's record names the skill and its hash, and carries none of its megabytes.
      const record = await api.database.query<{ runtime: { skills: Array<{ name: string; version: number; contentHash: string }> } }>(
        'select runtime from turns where chat_id = $1', [chat.id]);
      expect(record.rows[0]?.runtime.skills.find((skill) => skill.name === NAME)).toMatchObject({ version: 1, contentHash: given?.contentHash });
      expect(JSON.stringify(record.rows[0]?.runtime).length).toBeLessThan(5_000);

      const skills = api.app.get(SkillsService);
      // An agent the skill is not approved for is decided without reading the package.
      expect((await skills.resolveForTurn({ ...large, agentId: 'opencode' })).skills.some((skill) => skill.name === NAME)).toBe(false);

      // One changed byte in the largest stored file, its own stored hash left as it was.
      const original = await api.database.query<{ files: Array<{ path: string; content: string }> }>('select files from skill_versions where skill_name = $1 and version = 1', [NAME]);
      const stored = original.rows[0]?.files ?? [];
      const damaged = stored.map((file) => (file.path === 'data/icons-upstream.json' ? { ...file, content: file.content.replace('icon 7', 'icon 8') } : file));
      expect(JSON.stringify(damaged)).not.toBe(JSON.stringify(stored));
      await api.database.query('update skill_versions set files = $2::jsonb where skill_name = $1 and version = 1', [NAME, JSON.stringify(damaged)]);
      const held = await skills.resolveForTurn(large);
      expect(held.skills.some((skill) => skill.name === NAME)).toBe(false);
      expect(held.rejected).toEqual([{ name: NAME, version: 1, reason: 'hash_mismatch' }]);
      const heldBack = runner.runs.length;
      await readStream(await user.send(chat.id, 'again'));
      await until(() => Promise.resolve(runner.runs.length === heldBack + 1));
      expect(runner.runs[heldBack]?.runtime.skills.some((skill) => skill.name === NAME)).toBe(false);
      await until(async () => (await api.database.query(`select 1 from turns where chat_id = $1 and status in ('running', 'awaiting_answer')`, [chat.id])).rowCount === 0);

      await api.database.query('update skill_versions set files = $2::jsonb where skill_name = $1 and version = 1', [NAME, JSON.stringify(stored)]);
      expect((await skills.resolveForTurn(large)).rejected).toEqual([]);
      await admin.json<Skill>('PUT', `/admin/skills/${NAME}`, { enabled: false });
    });
  });
});
