import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { type Queryable, recordAudit } from '../admin/audit.js';
import { AGENTS } from '../agents/catalog.js';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../common/api-error.js';
import { Database } from '../database/database.js';
import type { TurnSkill } from '../turns/agent-runner.js';
import {
  ALLOWED_EXTENSIONS,
  hashPackage,
  MAX_SKILL_BYTES,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_FILES,
  type SkillFileInput,
  validatePackage,
} from './skill-package.js';
import { matchCategories } from './skill-rules.js';

export interface SkillCategory {
  id: string;
  label: string;
  keywords: string[];
}

export interface SkillVersionSummary {
  version: number;
  description: string;
  contentHash: string;
  bytes: number;
  fileCount: number;
  note: string;
  createdAt: string;
  /** E-mail address of the administrator who imported it; null for a host import or a removed account. */
  createdBy: string | null;
}

export interface SkillView {
  name: string;
  enabled: boolean;
  /** The version agents are given. Null until one is activated. */
  activeVersion: number | null;
  /** Catalog ids of the agents the skill may be given to. */
  agents: string[];
  alwaysOn: boolean;
  /** Ids of the categories that activate it. */
  categories: string[];
  updatedAt: string;
  /** Newest first. */
  versions: SkillVersionSummary[];
}

export interface SkillsView {
  skills: SkillView[];
  categories: SkillCategory[];
  limits: { maxFiles: number; maxFileBytes: number; maxBytes: number; extensions: string[] };
  agents: Array<{ id: string; label: string }>;
}

/** One version without the contents of its files. */
export interface SkillVersionDetail {
  name: string;
  version: number;
  description: string;
  /** The body of SKILL.md. */
  content: string;
  contentHash: string;
  bytes: number;
  note: string;
  createdAt: string;
  files: Array<{ path: string; bytes: number; sha256: string }>;
}

export interface SkillImport {
  skillMd: string;
  files: ReadonlyArray<SkillFileInput>;
  note: string;
}

export interface SkillPatch {
  enabled?: boolean | undefined;
  agents?: string[] | undefined;
  alwaysOn?: boolean | undefined;
  categories?: string[] | undefined;
}

/** `always`, `category:<id>` or `earlier_turn`. */
export type ResolvedSkill = TurnSkill & { reason: string };

export interface SkillResolution {
  skills: ResolvedSkill[];
  /** Versions that should have been given and were held back because their stored content no longer has its hash. */
  rejected: Array<{ name: string; version: number; reason: 'hash_mismatch' }>;
}

export interface SkillPreview {
  /** Ids of the categories the prompt falls into. */
  categories: string[];
  skills: Array<{ name: string; version: number; reason: string }>;
  rejected: SkillResolution['rejected'];
}

const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_VERSION = 2_147_483_647;
const AGENT_IDS: ReadonlyArray<string> = Object.keys(AGENTS);

export const MAX_CATEGORIES = 20;
export const MAX_KEYWORDS = 40;

/** The whole list of categories as an administrator sends it. Keywords are stored trimmed, lowercase and once each. */
export const categoriesSchema = z
  .array(
    z.object({
      id: z.string().max(40).regex(NAME),
      label: z.string().trim().min(1).max(80),
      keywords: z
        .array(z.string().trim().toLowerCase().min(1).max(40))
        .max(MAX_KEYWORDS)
        .transform((keywords) => [...new Set(keywords)]),
    }),
  )
  .max(MAX_CATEGORIES)
  .refine((categories) => new Set(categories.map((category) => category.id)).size === categories.length);

/** Files as a version stores them. Read back through this, so a damaged row is noticed and not trusted. */
const storedFiles = z.array(z.object({ path: z.string(), content: z.string(), sha256: z.string(), bytes: z.number() }));
/** The same files without their contents, as the database is asked for them when only the listing is wanted. */
const listedFiles = z.array(z.object({ path: z.string(), bytes: z.number(), sha256: z.string() }));

const SKILL_COLUMNS = `name, enabled, active_version as "activeVersion", agents, always_on as "alwaysOn", categories, updated_at as "updatedAt"`;
type SkillRow = Omit<SkillView, 'versions'>;

const unique = (values: ReadonlyArray<string>): string[] => [...new Set(values)];
const sameSet = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean =>
  left.length === right.length && left.every((value) => right.includes(value));
const byName = (left: { name: string }, right: { name: string }): number => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0);

/**
 * The skills an administrator has approved, and which of them a turn is given.
 *
 * A skill is a name with versions. A version is stored once and never edited; which one agents
 * get is the skill's active version, and going back is activating an older one. Importing
 * never changes what agents get: a new version waits until it is activated, and a new skill is
 * disabled until it is enabled.
 *
 * Nothing in a skill is run here and nothing is written to disk: this service stores text and
 * hands text to the turn lifecycle. A skill adds instructions and files to a sandbox; it does
 * not decide permissions, credentials, budgets or what the sandbox may reach.
 */
@Injectable()
export class SkillsService {
  constructor(@Inject(Database) private readonly database: Database) {}

  async list(): Promise<SkillsView> {
    return {
      skills: await this.views(this.database),
      categories: await this.categories(this.database),
      limits: { maxFiles: MAX_SKILL_FILES, maxFileBytes: MAX_SKILL_FILE_BYTES, maxBytes: MAX_SKILL_BYTES, extensions: [...ALLOWED_EXTENSIONS] },
      agents: Object.values(AGENTS).map(({ id, label }) => ({ id, label })),
    };
  }

  /** Stores a package as the next version of its skill. The version is not given to any agent until it is activated. */
  importVersion(actor: Principal, input: SkillImport): Promise<{ skill: SkillView; version: number }> {
    return this.importVersionAs(actor.userId, input);
  }

  /** The same import for the host command, where nobody is signed in: the record then has no actor. */
  async importVersionAs(actorId: string | null, input: SkillImport): Promise<{ skill: SkillView; version: number }> {
    const skill = validatePackage({ skillMd: input.skillMd, files: input.files });
    const note = input.note.trim();
    if (note.length > 200) throw new ApiError(422, 'invalid_input', 'A note may have at most 200 characters.');
    return this.locked(async (client) => {
      // A new skill is given to nobody until an administrator activates a version and enables it.
      await client.query('insert into skills (name, agents) values ($1, $2) on conflict (name) do nothing', [skill.name, AGENT_IDS]);
      const newest = await client.query<{ version: number; contentHash: string }>(
        'select version, content_hash as "contentHash" from skill_versions where skill_name = $1 order by version desc limit 1',
        [skill.name],
      );
      if (newest.rows[0]?.contentHash === skill.contentHash) {
        throw new ApiError(409, 'skill_unchanged', 'This is the same content as the newest version of the skill.');
      }
      const version = (newest.rows[0]?.version ?? 0) + 1;
      await client.query(
        `insert into skill_versions (skill_name, version, description, content, files, content_hash, bytes, note, created_by)
         values ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)`,
        [skill.name, version, skill.description, skill.content, JSON.stringify(skill.files), skill.contentHash, skill.bytes, note, actorId],
      );
      await client.query('update skills set updated_at = now() where name = $1', [skill.name]);
      await recordAudit(client, {
        actorId,
        action: 'skill_version_imported',
        target: `${skill.name}@${version}`,
        detail: { contentHash: skill.contentHash, bytes: skill.bytes, files: skill.files.length },
      });
      return { skill: await this.view(client, skill.name), version };
    });
  }

  /** Switches a skill on or off and sets which agents get it and when. */
  async update(actor: Principal, name: string, patch: SkillPatch): Promise<SkillView> {
    return this.locked(async (client) => {
      const current = await this.row(client, name);
      const agents = patch.agents === undefined ? current.agents : unique(patch.agents);
      const categories = patch.categories === undefined ? current.categories : unique(patch.categories);
      const alwaysOn = patch.alwaysOn ?? current.alwaysOn;
      const enabled = patch.enabled ?? current.enabled;

      if (agents.some((id) => !AGENT_IDS.includes(id))) throw new ApiError(422, 'invalid_input', 'Invalid input: agents.');
      const known = (await this.categories(client)).map((category) => category.id);
      // Only what the request sets is checked, so a skill can always be switched off.
      if (patch.categories !== undefined && categories.some((id) => !known.includes(id))) {
        throw new ApiError(422, 'invalid_input', 'Invalid input: categories.');
      }
      if (enabled && !current.enabled && current.activeVersion === null) {
        throw new ApiError(409, 'skill_no_active_version', 'Activate a version of the skill before enabling it.');
      }

      const rulesChanged = alwaysOn !== current.alwaysOn || !sameSet(agents, current.agents) || !sameSet(categories, current.categories);
      if (enabled === current.enabled && !rulesChanged) return this.view(client, name);
      await client.query('update skills set enabled = $2, agents = $3, always_on = $4, categories = $5, updated_at = now() where name = $1', [
        name, enabled, agents, alwaysOn, categories,
      ]);
      if (enabled !== current.enabled) {
        await recordAudit(client, { actorId: actor.userId, action: enabled ? 'skill_enabled' : 'skill_disabled', target: name });
      }
      if (rulesChanged) {
        await recordAudit(client, { actorId: actor.userId, action: 'skill_rules_changed', target: name, detail: { agents, alwaysOn, categories } });
      }
      return this.view(client, name);
    });
  }

  /** Makes a version the one agents get. Choosing an older version is how a skill is rolled back. */
  async activate(actor: Principal, name: string, version: number): Promise<SkillView> {
    return this.locked(async (client) => {
      const current = await this.row(client, name);
      const found = this.isVersion(version)
        ? await client.query('select 1 from skill_versions where skill_name = $1 and version = $2', [name, version])
        : undefined;
      if (found?.rowCount !== 1) throw new ApiError(404, 'skill_version_not_found', 'That version of the skill does not exist.');
      if (current.activeVersion === version) return this.view(client, name);
      await client.query('update skills set active_version = $2, updated_at = now() where name = $1', [name, version]);
      await recordAudit(client, {
        actorId: actor.userId,
        action: 'skill_version_activated',
        target: `${name}@${version}`,
        detail: { from: current.activeVersion, to: version },
      });
      return this.view(client, name);
    });
  }

  /** One version with the paths, sizes and hashes of its files. Their contents stay in the database. */
  async version(name: string, version: number): Promise<SkillVersionDetail> {
    await this.row(this.database, name);
    const found = this.isVersion(version)
      ? await this.database.query<Omit<SkillVersionDetail, 'name' | 'version' | 'files'> & { files: unknown }>(
          // A version can hold megabytes of files; only what is shown is taken out of them.
          `select description, content, content_hash as "contentHash", bytes, note, created_at as "createdAt",
                  coalesce((select jsonb_agg(jsonb_build_object('path', file->'path', 'bytes', file->'bytes', 'sha256', file->'sha256') order by position)
                            from jsonb_array_elements(files) with ordinality as listed (file, position)), '[]'::jsonb) as files
           from skill_versions where skill_name = $1 and version = $2`,
          [name, version],
        )
      : undefined;
    const row = found?.rows[0];
    if (row === undefined) throw new ApiError(404, 'skill_version_not_found', 'That version of the skill does not exist.');
    return { name, version, ...row, files: listedFiles.parse(row.files) };
  }

  /** One supporting file of a version, for an administrator to read. Only that file leaves the database. */
  async versionFile(name: string, version: number, path: string): Promise<{ path: string; content: string }> {
    await this.row(this.database, name);
    const found = this.isVersion(version)
      ? await this.database.query<{ content: string | null }>(
          `select (select file->>'content' from jsonb_array_elements(files) as stored (file) where file->>'path' = $3 limit 1) as content
           from skill_versions where skill_name = $1 and version = $2`,
          [name, version, path],
        )
      : undefined;
    const row = found?.rows[0];
    if (row === undefined) throw new ApiError(404, 'skill_version_not_found', 'That version of the skill does not exist.');
    if (row.content === null) throw new ApiError(404, 'skill_file_not_found', 'That version has no such file.');
    return { path, content: row.content };
  }

  /** Replaces the whole list of categories. One that a skill still uses cannot be left out. */
  async setCategories(actor: Principal, input: ReadonlyArray<SkillCategory>): Promise<SkillCategory[]> {
    const parsed = categoriesSchema.safeParse(input);
    if (!parsed.success) throw new ApiError(422, 'invalid_input', 'Invalid input: categories.');
    const categories = parsed.data;
    return this.locked(async (client) => {
      const ids = categories.map((category) => category.id);
      const used = await client.query<{ id: string }>(
        `select distinct category as id from skills, unnest(categories) as category where not (category = any($1::text[])) order by 1`,
        [ids],
      );
      if (used.rows.length > 0) {
        throw new ApiError(409, 'category_in_use', `A skill still uses ${used.rows.map((row) => row.id).join(', ')}. Remove it from the skill first.`);
      }
      await client.query('delete from skill_categories where not (id = any($1::text[]))', [ids]);
      for (const category of categories) {
        await client.query(
          `insert into skill_categories (id, label, keywords) values ($1, $2, $3)
           on conflict (id) do update set label = excluded.label, keywords = excluded.keywords`,
          [category.id, category.label, category.keywords],
        );
      }
      await recordAudit(client, {
        actorId: actor.userId,
        action: 'skill_categories_changed',
        detail: { categories: categories.map((category) => ({ id: category.id, keywords: category.keywords.length })) },
      });
      return this.categories(client);
    });
  }

  /**
   * The skills a turn is given, decided by rules alone: the skill is enabled, has an active
   * version and lists the agent, and it is always on, or the message falls into one of its
   * categories, or an earlier turn of the chat already had it (so a skill does not vanish from
   * a conversation when a later message happens not to repeat a keyword). It is always the
   * version active now. Each version's hash is computed again from what is stored; one that no
   * longer matches is held back and reported.
   */
  async resolveForTurn(
    input: { agentId: string; prompt: string; chatId: string | undefined },
    queryable: Queryable = this.database,
  ): Promise<SkillResolution> {
    const candidates = await queryable.query<{ name: string; version: number; alwaysOn: boolean; categories: string[] }>(
      `select name, active_version as version, always_on as "alwaysOn", categories
       from skills where enabled and active_version is not null and $1 = any(agents)`,
      [input.agentId],
    );
    if (candidates.rows.length === 0) return { skills: [], rejected: [] };

    const matched = matchCategories(input.prompt, await this.categories(queryable));
    const earlier = await this.givenEarlier(queryable, input.chatId);
    const reasons = new Map<string, string>();
    for (const skill of candidates.rows) {
      const category = matched.find((id) => skill.categories.includes(id));
      if (skill.alwaysOn) reasons.set(skill.name, 'always');
      else if (category !== undefined) reasons.set(skill.name, `category:${category}`);
      else if (earlier.has(skill.name)) reasons.set(skill.name, 'earlier_turn');
    }
    if (reasons.size === 0) return { skills: [], rejected: [] };

    // Contents are read only for the skills that were chosen, and for the version active now.
    const versions = await queryable.query<{ name: string; version: number; description: string; content: string; files: unknown; contentHash: string }>(
      `select skills.name, skill_versions.version, skill_versions.description, skill_versions.content, skill_versions.files,
              skill_versions.content_hash as "contentHash"
       from skills join skill_versions on skill_versions.skill_name = skills.name and skill_versions.version = skills.active_version
       where skills.enabled and skills.name = any($1::text[])`,
      [[...reasons.keys()]],
    );
    const resolution: SkillResolution = { skills: [], rejected: [] };
    for (const row of [...versions.rows].sort(byName)) {
      const files = storedFiles.safeParse(row.files);
      // The hash is computed from the contents themselves, never from the hashes stored beside them.
      if (!files.success || hashPackage({ name: row.name, description: row.description, body: row.content, files: files.data }) !== row.contentHash) {
        resolution.rejected.push({ name: row.name, version: row.version, reason: 'hash_mismatch' });
        continue;
      }
      resolution.skills.push({
        name: row.name,
        version: row.version,
        contentHash: row.contentHash,
        description: row.description,
        content: row.content,
        files: files.data.map(({ path, content }) => ({ path, content })),
        reason: reasons.get(row.name) ?? 'always',
      });
    }
    return resolution;
  }

  /** What a message would be given, for an administrator to try rules out. No chat is involved and nothing is stored. */
  async preview(input: { agentId: string; prompt: string }): Promise<SkillPreview> {
    if (!AGENT_IDS.includes(input.agentId)) throw new ApiError(422, 'invalid_input', 'Invalid input: agentId.');
    const resolution = await this.resolveForTurn({ ...input, chatId: undefined });
    return {
      categories: matchCategories(input.prompt, await this.categories(this.database)),
      skills: resolution.skills.map(({ name, version, reason }) => ({ name, version, reason })),
      rejected: resolution.rejected,
    };
  }

  /** Names of the skills earlier turns of the chat were given, as the turn lifecycle recorded them. */
  private async givenEarlier(queryable: Queryable, chatId: string | undefined): Promise<Set<string>> {
    const names = new Set<string>();
    if (chatId === undefined || !UUID.test(chatId)) return names;
    const { rows } = await queryable.query<{ skills: unknown }>(
      `select runtime->'skills' as skills from turns where chat_id = $1 and runtime is not null`,
      [chatId],
    );
    for (const { skills } of rows) {
      if (!Array.isArray(skills)) continue;
      for (const entry of skills as unknown[]) {
        const name = typeof entry === 'object' && entry !== null ? (entry as { name?: unknown }).name : undefined;
        if (typeof name === 'string') names.add(name);
      }
    }
    return names;
  }

  /** One transaction at a time for everything that changes skills, so versions are numbered without gaps or races. */
  private locked<T>(work: (client: Queryable) => Promise<T>): Promise<T> {
    return this.database.transaction(async (client) => {
      await client.query(`select pg_advisory_xact_lock(hashtext('skills'))`);
      return work(client);
    });
  }

  /** In id order: the table keeps no other order, and the order decides which category is named as the reason. */
  private async categories(queryable: Queryable): Promise<SkillCategory[]> {
    const { rows } = await queryable.query<SkillCategory>('select id, label, keywords from skill_categories order by id');
    return rows;
  }

  private async row(queryable: Queryable, name: string): Promise<SkillRow> {
    const found = NAME.test(name) ? await queryable.query<SkillRow>(`select ${SKILL_COLUMNS} from skills where name = $1`, [name]) : undefined;
    const row = found?.rows[0];
    if (row === undefined) throw new ApiError(404, 'skill_not_found', 'That skill does not exist.');
    return row;
  }

  private async view(queryable: Queryable, name: string): Promise<SkillView> {
    const [view] = await this.views(queryable, name);
    if (view === undefined) throw new ApiError(404, 'skill_not_found', 'That skill does not exist.');
    return view;
  }

  /** Skills with their version history. File contents are never read for this. */
  private async views(queryable: Queryable, name?: string): Promise<SkillView[]> {
    const only = name ?? null;
    const skills = await queryable.query<SkillRow>(`select ${SKILL_COLUMNS} from skills where ($1::text is null or name = $1) order by name`, [only]);
    const versions = await queryable.query<SkillVersionSummary & { skillName: string }>(
      `select skill_versions.skill_name as "skillName", skill_versions.version, skill_versions.description,
              skill_versions.content_hash as "contentHash", skill_versions.bytes, jsonb_array_length(skill_versions.files) as "fileCount",
              skill_versions.note, skill_versions.created_at as "createdAt", users.email as "createdBy"
       from skill_versions left join users on users.id = skill_versions.created_by
       where ($1::text is null or skill_versions.skill_name = $1) order by skill_versions.version desc`,
      [only],
    );
    return skills.rows.map((skill) => ({
      ...skill,
      versions: versions.rows
        .filter((version) => version.skillName === skill.name)
        .map(({ version, description, contentHash, bytes, fileCount, note, createdAt, createdBy }) => ({
          version, description, contentHash, bytes, fileCount, note, createdAt, createdBy,
        })),
    }));
  }

  private isVersion(version: number): boolean {
    return Number.isInteger(version) && version > 0 && version <= MAX_VERSION;
  }
}
