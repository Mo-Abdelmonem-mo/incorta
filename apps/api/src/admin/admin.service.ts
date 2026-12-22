import { type PoolStatus, SandboxPool } from '../sandbox/sandbox-pool.js';
import { Inject, Injectable } from '@nestjs/common';
import { AGENTS, MODELS, type ModelPricing, PRICING_VERSION, PROVIDERS, type ProviderId } from '../agents/catalog.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { Database } from '../database/database.js';
import { ProviderRegistry } from '../providers/provider-registry.js';
import { type Limits, PROVIDER_IDS, type Settings, SettingsService } from '../settings/settings.service.js';
import { TURN_USAGE_COLUMNS, type TurnUsage } from '../turns/turns.service.js';

/** Sums over a set of turns. Three different money figures, never added together. */
export interface UsageTotals {
  turns: number;
  completed: number;
  failed: number;
  cancelled: number;
  /** Tokens as agents reported them from inside their sandboxes. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Reported tokens at the price table: an estimate. */
  usageCostMicroUsd: number;
  /** Cost the agent itself reported, where it reports one. */
  reportedCostMicroUsd: number;
  /** Reservation accounting: what counts against the spending limits. */
  chargedMicroUsd: number;
}

/** Medians and 95th percentiles in milliseconds. Null when no turn in the set has the measurement. */
export interface LatencyStats {
  firstOutputP50: number | null;
  firstOutputP95: number | null;
  /** Turns that had to create their sandbox. */
  sandboxColdP50: number | null;
  sandboxColdP95: number | null;
  /** Turns that reattached to a sandbox. */
  sandboxWarmP50: number | null;
  /** Turns that took a sandbox from the warm pool. */
  sandboxPooledP50: number | null;
  sandboxPooledP95: number | null;
  activeP50: number | null;
  activeP95: number | null;
}

export interface TurnRecord extends TurnUsage {
  chatId: string | null;
  ownerId: string;
  providerId: string;
  errorCode: string | null;
  playground: boolean;
  promptVersion: number | null;
  /** Whether the sandbox came from the warm pool. */
  sandboxPooled: boolean | null;
}

export interface Overview {
  days: number;
  totals: UsageTotals;
  latency: LatencyStats;
  byModel: Array<UsageTotals & LatencyStats & { agentId: string; modelId: string; providerId: string }>;
  byDay: Array<{ day: string; turns: number; usageCostMicroUsd: number; chargedMicroUsd: number }>;
  providers: Array<{ id: ProviderId; label: string; limitMicroUsd: number; chargedMicroUsd: number }>;
  activeTurns: TurnRecord[];
  recentTurns: TurnRecord[];
  paused: boolean;
}

export interface CatalogView {
  pricingVersion: string;
  providers: Array<{
    id: ProviderId;
    label: string;
    /** The name of the host variable that holds the credential. The value is never read out. */
    credentialReference: string;
    credentialPresent: boolean;
    /** The only requests the credential is attached to. Fixed in code. */
    broker: { host: string; methods: ReadonlyArray<string>; paths: ReadonlyArray<string> };
  }>;
  agents: Array<{ id: string; label: string }>;
  models: Array<{
    id: string;
    label: string;
    providerId: ProviderId;
    pricing: ModelPricing;
    agents: Array<{ agentId: string; enabled: boolean }>;
  }>;
  profiles: Settings['profiles'];
  activePromptVersion: number | null;
}

export interface LimitsView {
  limits: Limits;
  /** The host's configuration: the loosest values that can be set here. */
  bounds: Limits;
  paused: boolean;
  /** Stored settings that cannot be read. While any is listed, no turn may start. */
  damaged: ReadonlyArray<string>;
  /** Fixed by the host and the sandbox image; shown for reference. */
  fixed: {
    questionWaitSeconds: number;
    sandboxCpu: string;
    sandboxMemory: string;
    sandboxLifetimeSeconds: number;
    rateLimits: AppConfig['rateLimits'];
  };
  /** Sandboxes created ahead of time and not yet given to a chat. */
  pool: PoolStatus;
}

export interface AuditRecord {
  id: number;
  at: string;
  actorEmail: string | null;
  action: string;
  target: string | null;
  detail: unknown;
}

const TOTALS = `count(*)::int as turns,
  count(*) filter (where status = 'completed')::int as completed,
  count(*) filter (where status in ('failed', 'interrupted'))::int as failed,
  count(*) filter (where status = 'cancelled')::int as cancelled,
  coalesce(sum(input_tokens), 0)::float8 as "inputTokens",
  coalesce(sum(output_tokens), 0)::float8 as "outputTokens",
  coalesce(sum(cache_read_tokens), 0)::float8 as "cacheReadTokens",
  coalesce(sum(cache_write_tokens), 0)::float8 as "cacheWriteTokens",
  coalesce(sum(usage_cost_microusd), 0)::float8 as "usageCostMicroUsd",
  coalesce(sum(reported_cost_microusd), 0)::float8 as "reportedCostMicroUsd",
  coalesce(sum(coalesce(charged_microusd, reserved_microusd) + abandoned_microusd), 0)::float8 as "chargedMicroUsd"`;

const percentile = (fraction: number, expression: string, filter = 'true'): string =>
  `(percentile_cont(${fraction}) within group (order by ${expression}) filter (where ${filter}))::float8`;
const ACTIVE_MS = `extract(epoch from finished_at - started_at) * 1000 - waiting_ms`;
const LATENCY = `${percentile(0.5, 'first_output_ms')} as "firstOutputP50",
  ${percentile(0.95, 'first_output_ms')} as "firstOutputP95",
  ${percentile(0.5, 'sandbox_ready_ms', 'sandbox_created and sandbox_pooled is not true')} as "sandboxColdP50",
  ${percentile(0.95, 'sandbox_ready_ms', 'sandbox_created and sandbox_pooled is not true')} as "sandboxColdP95",
  ${percentile(0.5, 'sandbox_ready_ms', 'sandbox_pooled')} as "sandboxPooledP50",
  ${percentile(0.95, 'sandbox_ready_ms', 'sandbox_pooled')} as "sandboxPooledP95",
  ${percentile(0.5, 'sandbox_ready_ms', 'not sandbox_created')} as "sandboxWarmP50",
  ${percentile(0.5, ACTIVE_MS)} as "activeP50",
  ${percentile(0.95, ACTIVE_MS)} as "activeP95"`;

/** One chat's turns added up. The three money figures stay apart, as everywhere else. */
export interface ChatUsage {
  chatId: string;
  ownerId: string | null;
  ownerEmail: string | null;
  /** What the chat is set to now; a chat can change its agent and model between turns. */
  agentId: string;
  modelId: string;
  providerId: string;
  playground: boolean;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Reported tokens at the price table: an estimate. */
  usageCostMicroUsd: number;
  /** Cost the agents themselves reported, where they report one. */
  reportedCostMicroUsd: number;
  /** Reservation accounting, including attempts a turn gave up on: what counts against the limits. */
  chargedMicroUsd: number;
  lastActivityAt: string;
}

export interface ChatUsagePage {
  /** Chats that still exist and have at least one turn. */
  total: number;
  limit: number;
  offset: number;
  chats: ChatUsage[];
}

export type SeriesWindow = 'days' | 'hours';

export interface SeriesPoint {
  /** The start of the day or hour, in the server's time zone: "2026-12-21" or "2026-12-21 14:00". */
  bucket: string;
  turns: number;
  failed: number;
  usageCostMicroUsd: number;
  firstOutputP50: number | null;
  firstOutputP95: number | null;
  activeP50: number | null;
  /** Turns that had to create their sandbox, took one from the warm pool, or reattached to one. */
  sandboxNew: number;
  sandboxPooled: number;
  sandboxReused: number;
}

export interface SeriesView {
  window: SeriesWindow;
  /** Every day or hour of the window, oldest first, including those in which nothing ran. */
  points: SeriesPoint[];
}

/** The windows the charts can show. Fixed here, so the unit never comes from a request. */
const SERIES: Readonly<Record<SeriesWindow, { unit: string; back: string; step: string; label: string }>> = {
  days: { unit: 'day', back: '13 days', step: '1 day', label: 'YYYY-MM-DD' },
  hours: { unit: 'hour', back: '23 hours', step: '1 hour', label: 'YYYY-MM-DD HH24:00' },
};

const TURN_RECORD = `${TURN_USAGE_COLUMNS}, turns.chat_id as "chatId", turns.owner_id as "ownerId",
  turns.provider_id as "providerId", turns.error_code as "errorCode",
  coalesce(chats.kind = 'playground', false) as playground, turns.prompt_version as "promptVersion"`;
const WITHIN = `started_at > now() - make_interval(days => $1)`;

/**
 * What the control center reads. Everything here is about turns as records: who ran what,
 * for how long, at what reported usage. No query returns message content.
 */
@Injectable()
export class AdminService {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(SettingsService) private readonly settings: SettingsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SandboxPool) private readonly pool: SandboxPool,
    @Inject(ProviderRegistry) private readonly providerRegistry: ProviderRegistry,
  ) {}

  async overview(days: number): Promise<Overview> {
    const [settings, totals, byModel, byDay, spent, activeTurns, recentTurns] = await Promise.all([
      this.settings.read(),
      this.database.query<UsageTotals & LatencyStats>(`select ${TOTALS}, ${LATENCY} from turns where ${WITHIN}`, [days]),
      this.database.query<Overview['byModel'][number]>(
        `select agent_id as "agentId", model_id as "modelId", provider_id as "providerId", ${TOTALS}, ${LATENCY}
         from turns where ${WITHIN} group by agent_id, model_id, provider_id order by count(*) desc`,
        [days],
      ),
      this.database.query<Overview['byDay'][number]>(
        `select to_char(date_trunc('day', started_at), 'YYYY-MM-DD') as day, count(*)::int as turns,
                coalesce(sum(usage_cost_microusd), 0)::float8 as "usageCostMicroUsd",
                coalesce(sum(coalesce(charged_microusd, reserved_microusd) + abandoned_microusd), 0)::float8 as "chargedMicroUsd"
         from turns where ${WITHIN} group by 1 order by 1`,
        [days],
      ),
      // All time, exactly as the limit itself is checked when a turn starts.
      this.database.query<{ providerId: ProviderId; charged: number }>(
        `select provider_id as "providerId", sum(coalesce(charged_microusd, reserved_microusd) + abandoned_microusd)::float8 as charged
         from turns group by provider_id`,
      ),
      this.turnRecords(`turns.status in ('running', 'awaiting_answer')`, 100),
      this.turnRecords('true', 50),
    ]);
    const [all] = totals.rows;
    if (all === undefined) throw new Error('The totals query returned nothing.');
    const { firstOutputP50, firstOutputP95, sandboxColdP50, sandboxColdP95, sandboxWarmP50, sandboxPooledP50, sandboxPooledP95, activeP50, activeP95, ...sums } = all;
    return {
      days,
      totals: sums,
      latency: { firstOutputP50, firstOutputP95, sandboxColdP50, sandboxColdP95, sandboxWarmP50, sandboxPooledP50, sandboxPooledP95, activeP50, activeP95 },
      byModel: byModel.rows,
      byDay: byDay.rows,
      providers: PROVIDER_IDS.map((id) => ({
        id,
        label: PROVIDERS[id].label,
        limitMicroUsd: settings.limits.spendLimitMicroUsd[id],
        chargedMicroUsd: spent.rows.find((row) => row.providerId === id)?.charged ?? 0,
      })),
      activeTurns,
      recentTurns,
      paused: settings.paused,
    };
  }

  private async turnRecords(where: string, limit: number, values: unknown[] = []): Promise<TurnRecord[]> {
    const { rows } = await this.database.query<TurnRecord>(
      `select ${TURN_RECORD} from turns left join chats on chats.id = turns.chat_id
       where ${where} order by turns.started_at desc limit ${limit}`,
      values,
    );
    return rows;
  }

  /** The administrator's own playground runs, newest first, for comparing outcomes side by side. */
  playgroundRuns(adminId: string): Promise<TurnRecord[]> {
    return this.turnRecords(`chats.kind = 'playground' and turns.owner_id = $1`, 50, [adminId]);
  }

  async catalog(): Promise<CatalogView> {
    const settings = await this.settings.read();
    return {
      pricingVersion: PRICING_VERSION,
      providers: PROVIDER_IDS.map((id) => {
        const { label, credentialEnv, broker } = PROVIDERS[id];
        return {
          id,
          label,
          credentialReference: credentialEnv,
          credentialPresent: this.providerRegistry.apiKey(id) !== undefined,
          broker: { host: broker.host, methods: broker.methods, paths: broker.paths },
        };
      }),
      agents: Object.values(AGENTS).map(({ id, label }) => ({ id, label })),
      models: MODELS.map((model) => ({
        id: model.id,
        label: model.label,
        providerId: model.provider,
        pricing: model.pricing,
        agents: model.agents.map((agentId) => ({
          agentId,
          enabled: this.settings.offered(settings, agentId, model.id) !== undefined,
        })),
      })),
      profiles: settings.profiles,
      activePromptVersion: settings.activePromptVersion,
    };
  }

  async limits(): Promise<LimitsView> {
    const settings = await this.settings.read();
    return {
      limits: settings.limits,
      bounds: this.settings.bounds(),
      paused: settings.paused,
      damaged: settings.damaged,
      fixed: {
        questionWaitSeconds: this.config.turns.questionWaitSeconds,
        sandboxCpu: this.config.sandbox.resource.cpu,
        sandboxMemory: this.config.sandbox.resource.memory,
        sandboxLifetimeSeconds: this.config.sandbox.timeoutSeconds,
        rateLimits: this.config.rateLimits,
      },
      pool: await this.pool.status(),
    };
  }

  /**
   * Usage added up per chat, the most recently active first. Only chats that still exist:
   * the turns of a deleted chat stay in every other total. No title and no message is read.
   */
  async chatUsage(limit: number, offset: number): Promise<ChatUsagePage> {
    const [chats, total] = await Promise.all([
      this.database.query<ChatUsage>(
        `select chats.id as "chatId", chats.owner_id as "ownerId", users.email as "ownerEmail",
                chats.agent_id as "agentId", chats.model_id as "modelId", chats.provider_id as "providerId",
                chats.kind = 'playground' as playground,
                count(*)::int as turns,
                coalesce(sum(turns.input_tokens), 0)::float8 as "inputTokens",
                coalesce(sum(turns.output_tokens), 0)::float8 as "outputTokens",
                coalesce(sum(turns.cache_read_tokens), 0)::float8 as "cacheReadTokens",
                coalesce(sum(turns.cache_write_tokens), 0)::float8 as "cacheWriteTokens",
                coalesce(sum(turns.usage_cost_microusd), 0)::float8 as "usageCostMicroUsd",
                coalesce(sum(turns.reported_cost_microusd), 0)::float8 as "reportedCostMicroUsd",
                coalesce(sum(coalesce(turns.charged_microusd, turns.reserved_microusd) + turns.abandoned_microusd), 0)::float8 as "chargedMicroUsd",
                max(turns.started_at) as "lastActivityAt"
         from turns join chats on chats.id = turns.chat_id left join users on users.id = chats.owner_id
         group by chats.id, users.email
         order by max(turns.started_at) desc, chats.id limit $1 offset $2`,
        [limit, offset],
      ),
      this.database.query<{ total: number }>('select count(distinct chat_id)::int as total from turns where chat_id is not null'),
    ]);
    return { total: total.rows[0]?.total ?? 0, limit, offset, chats: chats.rows };
  }

  /** What the charts draw: one row per day of the last 14, or per hour of the last 24. */
  async series(window: SeriesWindow): Promise<SeriesView> {
    const { unit, back, step, label } = SERIES[window];
    const { rows } = await this.database.query<SeriesPoint>(
      `select to_char(bucket, '${label}') as bucket,
              count(turns.id)::int as turns,
              count(turns.id) filter (where status in ('failed', 'interrupted'))::int as failed,
              coalesce(sum(usage_cost_microusd), 0)::float8 as "usageCostMicroUsd",
              ${percentile(0.5, 'first_output_ms')} as "firstOutputP50",
              ${percentile(0.95, 'first_output_ms')} as "firstOutputP95",
              ${percentile(0.5, ACTIVE_MS)} as "activeP50",
              count(turns.id) filter (where sandbox_created and sandbox_pooled is not true)::int as "sandboxNew",
              count(turns.id) filter (where sandbox_pooled)::int as "sandboxPooled",
              count(turns.id) filter (where not sandbox_created)::int as "sandboxReused"
       from generate_series(date_trunc('${unit}', now()) - interval '${back}', date_trunc('${unit}', now()), interval '${step}') as bucket
       left join turns on turns.started_at >= bucket and turns.started_at < bucket + interval '${step}'
       group by bucket order by bucket`,
    );
    return { window, points: rows };
  }

  async audit(limit: number, beforeId: number | undefined): Promise<AuditRecord[]> {
    const { rows } = await this.database.query<AuditRecord>(
      `select audit_log.id::int as id, audit_log.at, users.email as "actorEmail", audit_log.action,
              audit_log.target, audit_log.detail
       from audit_log left join users on users.id = audit_log.actor_id
       where ($2::bigint is null or audit_log.id < $2) order by audit_log.id desc limit $1`,
      [limit, beforeId ?? null],
    );
    return rows;
  }
}
