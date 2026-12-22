import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { type AuditEntry, type Queryable, recordAudit } from '../admin/audit.js';
import { type AgentSelection, MODELS, PROVIDERS, type ProviderId, resolveSelection } from '../agents/catalog.js';
import {
  type Breaker,
  breakerSchema,
  DEFAULT_ROUTING,
  type OperationId,
  OUTPUT_TOKEN_BOUNDS,
  type Route,
  routeProblem,
  routeSchema,
  type Routing,
  routingSchema,
  unsupportedSetting,
} from '../turns/routing.js';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../common/api-error.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { Database } from '../database/database.js';

export interface Limits {
  /** Total each provider may be charged, by this application's accounting. */
  spendLimitMicroUsd: Record<ProviderId, number>;
  reservationMicroUsd: number;
  maxTurnSeconds: number;
  maxActiveTurns: number;
}

export const PROFILE_IDS = ['fast', 'balanced', 'quality', 'economy'] as const;
export type ProfileId = (typeof PROFILE_IDS)[number];
/** A shortcut to an agent and a model, with the effort and output limit its chats run with. */
export interface Profile {
  agentId: string;
  modelId: string;
  /** Null: the agent's own default. */
  effort: string | null;
  maxOutputTokens: number | null;
}
export type Profiles = Record<ProfileId, Profile>;

const DEFAULT_PROFILES: Profiles = {
  fast: { agentId: 'claude-code', modelId: 'claude-haiku-5-5', effort: 'low', maxOutputTokens: null },
  balanced: { agentId: 'claude-code', modelId: 'claude-sonnet-5-5', effort: 'medium', maxOutputTokens: null },
  quality: { agentId: 'opencode', modelId: 'gpt-5.6-sol', effort: 'high', maxOutputTokens: null },
  economy: { agentId: 'opencode', modelId: 'gpt-5.4-mini', effort: 'low', maxOutputTokens: null },
};

export interface PromptVersion {
  version: number;
  body: string;
  note: string;
  createdAt: string;
}

export interface Settings {
  limits: Limits;
  /** True while an administrator has stopped new turns from starting. */
  paused: boolean;
  /** Agent and model pairs taken out of use, as `agent/model`. */
  disabledPairs: ReadonlyArray<string>;
  profiles: Profiles;
  activePromptVersion: number | null;
  /** Per operation: what may run it, with which settings, and what happens when a model cannot be used. */
  routing: Routing;
  /**
   * Stored settings that exist but can no longer be read. While any is listed no turn may
   * start: an unreadable limit, pause or model switch must not turn into "no restriction".
   */
  damaged: ReadonlyArray<string>;
}

const amount = z.number().int().min(0);
const limitsSchema = z.object({
  spendLimitMicroUsd: z.object({ anthropic: amount, openai: amount }),
  reservationMicroUsd: amount,
  maxTurnSeconds: z.number().int().positive(),
  maxActiveTurns: z.number().int().positive(),
});
// Profiles saved before effort existed have none: they read as "the agent's default".
const pick = z.object({
  agentId: z.string(),
  modelId: z.string(),
  effort: z.string().min(1).max(20).nullable().default(null),
  maxOutputTokens: z.number().int().min(OUTPUT_TOKEN_BOUNDS.min).max(OUTPUT_TOKEN_BOUNDS.max).nullable().default(null),
});
const stored = {
  limits: limitsSchema,
  paused: z.boolean(),
  disabled_pairs: z.array(z.string()),
  profiles: z.object({ fast: pick, balanced: pick, quality: pick, economy: pick }),
  active_prompt: z.number().int().nullable(),
  routing: routingSchema,
};
type StoredKey = keyof typeof stored;

const pairKey = (agentId: string, modelId: string): string => `${agentId}/${modelId}`;
const ALL_PAIRS: ReadonlyArray<string> = MODELS.flatMap((model) => model.agents.map((agentId) => pairKey(agentId, model.id)));

/**
 * What an administrator has set, on top of the host's configuration.
 *
 * The environment is the outer bound and only the host owner can change it: an administrator
 * can lower a spending limit, shorten a turn, allow fewer turns at once or reserve more per
 * turn, never the opposite. Which requests a credential may be attached to is not a setting at
 * all; it stays in the catalog, in code.
 */
@Injectable()
export class SettingsService {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** The loosest limits an administrator may set: the host's configuration. */
  bounds(): Limits {
    return {
      spendLimitMicroUsd: {
        anthropic: this.config.providers.anthropic.spendLimitMicroUsd,
        openai: this.config.providers.openai.spendLimitMicroUsd,
      },
      reservationMicroUsd: this.config.turns.reservationMicroUsd,
      maxTurnSeconds: this.config.turns.maxSeconds,
      maxActiveTurns: this.config.turns.maxActive,
    };
  }

  /** Pass a transaction's client to read under that transaction's locks. */
  async read(queryable: Queryable = this.database): Promise<Settings> {
    const { rows } = await queryable.query<{ key: string; value: unknown }>('select key, value from settings');
    const damaged: string[] = [];
    // A setting that was never saved has its default. One that was saved and no longer parses
    // is reported instead, and its default below is only what the control center shows.
    const value = <Key extends StoredKey>(key: Key): z.infer<(typeof stored)[Key]> | undefined => {
      const row = rows.find((candidate) => candidate.key === key);
      if (row === undefined) return undefined;
      const parsed = stored[key].safeParse(row.value);
      if (!parsed.success) damaged.push(key);
      return parsed.success ? (parsed.data as z.infer<(typeof stored)[Key]>) : undefined;
    };
    return {
      limits: this.withinBounds(value('limits') ?? this.bounds()),
      paused: value('paused') ?? false,
      // An unreadable list counts as every pair switched off, so that the next switch an
      // administrator makes cannot quietly bring back pairs that were out of use.
      disabledPairs: value('disabled_pairs') ?? (damaged.includes('disabled_pairs') ? ALL_PAIRS : []),
      profiles: value('profiles') ?? DEFAULT_PROFILES,
      activePromptVersion: value('active_prompt') ?? null,
      routing: value('routing') ?? DEFAULT_ROUTING,
      damaged,
    };
  }

  /** The host's configuration may have been tightened since a value was stored. */
  private withinBounds(limits: Limits): Limits {
    const bounds = this.bounds();
    return {
      spendLimitMicroUsd: {
        anthropic: Math.min(limits.spendLimitMicroUsd.anthropic, bounds.spendLimitMicroUsd.anthropic),
        openai: Math.min(limits.spendLimitMicroUsd.openai, bounds.spendLimitMicroUsd.openai),
      },
      reservationMicroUsd: Math.max(limits.reservationMicroUsd, bounds.reservationMicroUsd),
      maxTurnSeconds: Math.min(limits.maxTurnSeconds, bounds.maxTurnSeconds),
      maxActiveTurns: Math.min(limits.maxActiveTurns, bounds.maxActiveTurns),
    };
  }

  /** The selection, if the catalog defines it and it has not been taken out of use. */
  offered(settings: Settings, agentId: string, modelId: string): AgentSelection | undefined {
    return settings.disabledPairs.includes(pairKey(agentId, modelId)) ? undefined : resolveSelection(agentId, modelId);
  }

  async setLimits(actor: Principal, input: unknown): Promise<Settings> {
    const limits = limitsSchema.safeParse(input);
    if (!limits.success) throw new ApiError(400, 'invalid_input', 'Invalid input: limits.');
    const allowed = this.withinBounds(limits.data);
    if (JSON.stringify(allowed) !== JSON.stringify(limits.data)) {
      throw new ApiError(422, 'outside_host_limits', 'A value is looser than the host configuration allows.');
    }
    return this.save(actor, 'limits', limits.data, { action: 'limits_changed', detail: { limits: limits.data } });
  }

  setPaused(actor: Principal, paused: boolean): Promise<Settings> {
    return this.save(actor, 'paused', paused, { action: paused ? 'new_turns_paused' : 'new_turns_resumed' });
  }

  async setPairEnabled(actor: Principal, agentId: string, modelId: string, enabled: boolean): Promise<Settings> {
    this.requireDefined(agentId, modelId);
    const key = pairKey(agentId, modelId);
    return this.change(actor, (settings) => ({
      key: 'disabled_pairs',
      value: enabled ? settings.disabledPairs.filter((pair) => pair !== key) : [...new Set([...settings.disabledPairs, key])],
      audit: { action: enabled ? 'model_enabled' : 'model_disabled', target: key },
    }));
  }

  /** A profile's settings must be ones its own agent passes on: anything else is refused, not dropped. */
  async setProfile(actor: Principal, profileId: ProfileId, profile: Profile): Promise<Settings> {
    const selection = this.requireDefined(profile.agentId, profile.modelId);
    const setting = unsupportedSetting(selection.agent.id, { ...profile, providerRetries: null });
    if (setting !== undefined) {
      throw new ApiError(422, 'unsupported_parameter', `${selection.agent.label} does not support ${setting}.`);
    }
    return this.change(actor, (settings) => ({
      key: 'profiles',
      value: { ...settings.profiles, [profileId]: profile },
      audit: { action: 'profile_changed', target: profileId, detail: { ...profile } },
    }));
  }

  /** Replaces one operation's route. Refused when a setting cannot reach every agent the route allows. */
  async setRoute(actor: Principal, operation: OperationId, input: unknown): Promise<Settings> {
    const parsed = routeSchema.safeParse(input);
    if (!parsed.success) throw new ApiError(400, 'invalid_input', 'Invalid input: route.');
    const route: Route = parsed.data;
    const problem = routeProblem(route);
    if (problem !== undefined) throw new ApiError(422, problem.code, problem.message);
    if (route.promptVersion !== null) await this.promptBody(route.promptVersion);
    return this.change(actor, (settings) => {
      if (route.timeoutSeconds !== null && route.timeoutSeconds > settings.limits.maxTurnSeconds) {
        throw new ApiError(422, 'outside_host_limits', 'The timeout is longer than the turn limit in Limits & Security.');
      }
      return {
        key: 'routing',
        value: { ...settings.routing, routes: { ...settings.routing.routes, [operation]: route } },
        audit: { action: 'route_changed', target: operation, detail: { ...route } },
      };
    });
  }

  async setBreaker(actor: Principal, input: unknown): Promise<Settings> {
    const parsed = breakerSchema.safeParse(input);
    if (!parsed.success) throw new ApiError(400, 'invalid_input', 'Invalid input: breaker.');
    const breaker: Breaker = parsed.data;
    return this.change(actor, (settings) => ({
      key: 'routing',
      value: { ...settings.routing, breaker },
      audit: { action: 'breaker_changed', detail: { ...breaker } },
    }));
  }

  private requireDefined(agentId: string, modelId: string): AgentSelection {
    const selection = resolveSelection(agentId, modelId);
    if (selection === undefined) throw new ApiError(422, 'unsupported_selection', 'This agent cannot run this model.');
    return selection;
  }

  async prompts(): Promise<PromptVersion[]> {
    const { rows } = await this.database.query<PromptVersion>(
      'select version, body, note, created_at as "createdAt" from prompt_versions order by version desc',
    );
    return rows;
  }

  /** Stores a new version. It is not used until it is activated. */
  async createPrompt(actor: Principal, body: string, note: string): Promise<PromptVersion> {
    return this.database.transaction(async (client) => {
      const { rows } = await client.query<PromptVersion>(
        `insert into prompt_versions (body, note, created_by) values ($1, $2, $3)
         returning version, body, note, created_at as "createdAt"`,
        [body, note, actor.userId],
      );
      const [created] = rows;
      if (created === undefined) throw new Error('The prompt was not saved.');
      await recordAudit(client, { actorId: actor.userId, action: 'prompt_version_created', target: String(created.version) });
      return created;
    });
  }

  /** Makes a version the one every new turn uses. Null goes back to no added instructions. */
  async activatePrompt(actor: Principal, version: number | null): Promise<Settings> {
    if (version !== null) await this.promptBody(version);
    return this.save(actor, 'active_prompt', version, {
      action: version === null ? 'prompt_deactivated' : 'prompt_activated',
      ...(version === null ? {} : { target: String(version) }),
    });
  }

  async promptBody(version: number, queryable: Queryable = this.database): Promise<string> {
    const { rows } = await queryable.query<{ body: string }>('select body from prompt_versions where version = $1', [version]);
    const [row] = rows;
    if (row === undefined) throw new ApiError(404, 'prompt_not_found', 'That prompt version does not exist.');
    return row.body;
  }

  private save(actor: Principal, key: StoredKey, value: unknown, audit: Omit<AuditEntry, 'actorId'>): Promise<Settings> {
    return this.change(actor, () => ({ key, value, audit }));
  }

  /** Reads, changes and records under one lock, so two administrators cannot overwrite each other. */
  private change(
    actor: Principal,
    next: (current: Settings) => { key: StoredKey; value: unknown; audit: Omit<AuditEntry, 'actorId'> },
  ): Promise<Settings> {
    return this.database.transaction(async (client) => {
      await client.query(`select pg_advisory_xact_lock(hashtext('settings'))`);
      const { key, value, audit } = next(await this.read(client));
      await client.query(
        `insert into settings (key, value, updated_by) values ($1, $2, $3)
         on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()`,
        [key, JSON.stringify(value), actor.userId],
      );
      await recordAudit(client, { ...audit, actorId: actor.userId });
      return this.read(client);
    });
  }
}

/** Provider ids in a fixed order, for listings. */
export const PROVIDER_IDS = Object.keys(PROVIDERS) as ProviderId[];
