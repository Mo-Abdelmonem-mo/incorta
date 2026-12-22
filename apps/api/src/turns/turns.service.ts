import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai';
import { type AgentSelection, costMicroUsd, PRICING_VERSION, resolveSelection } from '../agents/catalog.js';
import type { Principal } from '../auth/principal.js';
import { ChatsService } from '../chats/chats.service.js';
import { ApiError } from '../common/api-error.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { recordAudit } from '../admin/audit.js';
import { Database, isForeignKeyViolation, isUniqueViolation } from '../database/database.js';
import { ProviderRegistry } from '../providers/provider-registry.js';
import { SandboxLifecycle } from '../sandbox/sandbox-lifecycle.js';
import { type Settings, SettingsService } from '../settings/settings.service.js';
import { skillsUsedBy } from '../skills/skill-usage.js';
import { SkillsService } from '../skills/skills.service.js';
import {
  AGENT_RUNNER,
  AgentRunFailed,
  type AgentRunner,
  type AgentTurnOutcome,
  type PendingQuestion,
  type TurnSkill,
  WorkspaceUnavailable,
} from './agent-runner.js';
import { Availability, availabilityKey } from './availability.js';
import { fallbacksFor, type OperationId, type Route, routeAllows, type RouteSettings, unsupportedSetting } from './routing.js';
import { TurnEvents } from './turn-events.js';

export type TurnStatus = 'running' | 'awaiting_answer' | 'completed' | 'cancelled' | 'failed' | 'interrupted';

export interface TurnSummary {
  id: string;
  status: TurnStatus;
  assistantMessageId: string;
  pendingQuestion: PendingQuestion | null;
  errorCode: string | null;
}

/** What a turn used and how long it took, for its owner and for the control center. */
export interface TurnUsage {
  id: string;
  assistantMessageId: string;
  status: TurnStatus;
  agentId: string;
  modelId: string;
  /** Token counts as the agent reported them from inside the sandbox. Null when it reported none. */
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  /** The reported tokens at the price table: an estimate, not an invoice. */
  usageCostMicroUsd: number | null;
  /** What the turn counts against the spending limit: never less than its reservation. */
  chargedMicroUsd: number | null;
  startedAt: string;
  finishedAt: string | null;
  /** Running time without the time spent waiting for answers. Null while the turn runs. */
  activeMs: number | null;
  waitingMs: number;
  firstOutputMs: number | null;
  sandboxReadyMs: number | null;
  sandboxCreated: boolean | null;
  sandboxPooled: boolean | null;
  phaseMs: Record<string, number> | null;
  /** The chat's model, when another one answered. Null when the model above is the one that was asked for. */
  requestedModelId: string | null;
  /** The chat's agent, when another one answered. Null when it is the same. */
  requestedAgentId: string | null;
  /** Why the turn did not complete. A name, never a message. */
  errorCode: string | null;
  runtime: TurnRuntime | null;
}

/** Why a model was passed over or given up on. Names only. */
export type AttemptReason =
  | 'disabled'
  | 'not_allowed'
  | 'not_configured'
  | 'unsupported_parameter'
  | 'circuit_open'
  | 'provider_unavailable';

export interface TurnAttempt {
  agentId: string;
  modelId: string;
  /** `skipped`: never sent to the provider. `failed`: the provider answered with an outage. `used`: this one ran the turn. */
  result: 'skipped' | 'failed' | 'used';
  reason: AttemptReason | null;
  providerStatus?: number;
}

/**
 * The settings a turn ran with and the skills it was given, kept with the turn. Names, versions
 * and numbers only: no credential and no prompt text is ever part of it.
 */
export interface TurnRuntime {
  operation: OperationId;
  profileId: string | null;
  effort: string | null;
  maxOutputTokens: number | null;
  providerRetries: number | null;
  timeoutSeconds: number;
  promptVersion: number | null;
  skills: Array<{ name: string; version: number; contentHash: string; reason: string }>;
  /** `provisioned`: the adapter wrote them into the sandbox before the agent started. */
  skillsOutcome: 'none' | 'provisioned' | 'not_reached';
  /**
   * Provisioned skills for which the turn's tool calls show a file of that skill being read or
   * run. A skill the model only read from its context leaves no such trace, so a name missing
   * here is not proof that the skill went unused.
   */
  skillsUsed: string[];
  /** Approved versions that were held back because their stored content no longer matched its hash. */
  skillsRejected: Array<{ name: string; version: number; reason: string }>;
  attempts: TurnAttempt[];
}

/** What a turn carries from admission into its run. */
interface TurnPlan {
  requested: AgentSelection;
  selection: AgentSelection;
  /** True when the route names another pair or allows a retry, so an outage need not end the turn. */
  fallbackPossible: boolean;
  runtime: TurnRuntime;
  skills: ReadonlyArray<TurnSkill>;
  instructions: string | undefined;
  prompt: string;
}

export const TURN_USAGE_COLUMNS = `turns.id, turns.assistant_message_id as "assistantMessageId", turns.status,
  turns.agent_id as "agentId", turns.model_id as "modelId",
  turns.input_tokens::float8 as "inputTokens", turns.output_tokens::float8 as "outputTokens",
  turns.cache_read_tokens::float8 as "cacheReadTokens", turns.cache_write_tokens::float8 as "cacheWriteTokens",
  turns.usage_cost_microusd::float8 as "usageCostMicroUsd", turns.charged_microusd::float8 as "chargedMicroUsd",
  turns.started_at as "startedAt", turns.finished_at as "finishedAt",
  (extract(epoch from turns.finished_at - turns.started_at) * 1000 - turns.waiting_ms)::float8 as "activeMs",
  turns.waiting_ms::float8 as "waitingMs", turns.first_output_ms as "firstOutputMs",
  turns.sandbox_ready_ms as "sandboxReadyMs", turns.sandbox_created as "sandboxCreated",
  turns.sandbox_pooled as "sandboxPooled", turns.phase_ms as "phaseMs",
  turns.requested_model_id as "requestedModelId", turns.requested_agent_id as "requestedAgentId", turns.runtime,
  turns.error_code as "errorCode"`;

const TURN_COLUMNS = `id, status, assistant_message_id as "assistantMessageId",
  pending_question as "pendingQuestion", error_code as "errorCode"`;
const ACTIVE = `('running', 'awaiting_answer')`;
/** What a turn counts against a limit: its charge, or its reservation while it runs, plus attempts it gave up on. */
const CHARGE = `coalesce(charged_microusd, reserved_microusd) + abandoned_microusd`;
/** An account's own limit, read with the totals: digits, `none` for an account without one, null when the account has no row. */
const accountLimitOf = (owner: string): string => `(select coalesce(spend_limit_microusd::text, 'none') from users where id = ${owner})`;

/**
 * The account's limit as a number, or null when it has none. Undefined when it cannot be read:
 * no row, or a value that is not an exact whole amount. The caller then starts nothing, because
 * "no limit" is the loosest answer and must never be the guess.
 */
function readAccountLimit(stored: string | null | undefined): number | null | undefined {
  if (stored === 'none') return null;
  const value = typeof stored === 'string' && /^\d+$/.test(stored) ? Number(stored) : Number.NaN;
  return Number.isSafeInteger(value) ? value : undefined;
}

/** Whether one more reservation would pass the account's limit. A limit of nothing allows nothing, also on a host that reserves nothing. */
const overAccountLimit = (limit: number | null, counted: number, reservation: number): boolean =>
  limit !== null && (limit === 0 || counted + reservation > limit);
const PERSIST_INTERVAL_MS = 2000;
/** How long a stopped agent gets to wind down before the turn is recorded without it. */
const STOP_GRACE_MS = 15_000;
const RECORD_ATTEMPTS = 5;
/** How long an emergency stop waits for turns that are being admitted, to count them. */
const ADMISSION_WAIT_MS = 2000;
/** Bounds on one turn's event log, so a runaway agent cannot fill Redis. */
const MAX_TURN_EVENTS = 50_000;
const MAX_TURN_EVENT_BYTES = 32 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 4;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Why a turn was ended from outside the agent. Carried as the abort reason. */
class TurnEnded extends Error {
  constructor(
    readonly status: Exclude<TurnStatus, 'running' | 'awaiting_answer' | 'completed'>,
    readonly code: string | null,
  ) {
    super(code ?? status);
  }
}

/** What the user is told when a turn does not complete. Never derived from an internal error. */
const USER_MESSAGES: Readonly<Record<string, string>> = {
  deadline_exceeded: 'The turn ran longer than allowed and was stopped.',
  answer_timeout: 'The question was not answered in time, so the turn was stopped.',
  stream_unavailable: 'The live stream was lost, so the turn was stopped.',
  output_limit_exceeded: 'The turn produced more output than is allowed and was stopped.',
  api_stopping: 'The server restarted while this turn was running.',
  agent_failed: 'The agent could not complete this turn.',
  provider_unavailable: 'The model provider could not take the request. Nothing was changed; send the message again to retry.',
  continuation_required:
    'The model provider stopped answering during this turn, and the agent may already have acted. Nothing was run again. Check the answer so far and the files, then send a message to continue.',
  workspace_unavailable: "This chat's files could not be moved or restored, so the turn did not start. Nothing was changed.",
};
/** How much of the earlier conversation is handed to a new agent session. The most recent part is kept. */
const TRANSCRIPT_CHARACTERS = 24_000;
const TRANSCRIPT_MESSAGES = 60;

interface ActiveTurn {
  chatId: string;
  /** Whose key the attempt in progress runs with. Unset until the first attempt begins. */
  providerId?: string;
  abort: AbortController;
  /** Settles when the turn has been fully recorded. Never rejects. */
  done: Promise<void>;
  answer?: { toolCallId: string; resolve: (output: unknown) => void };
}

/** Measured while a turn runs, on this process's clock. */
interface TurnTiming {
  sandboxReadyMs?: number;
  sandboxCreated?: boolean;
  sandboxPooled?: boolean;
  firstOutputMs?: number;
  waitingMs: number;
  /** Milliseconds from the start of the turn's run to each step, on a monotonic clock. */
  phases?: Record<string, number>;
}

/**
 * JSON for a `jsonb` column. PostgreSQL refuses a NUL and half a surrogate pair there, and text
 * from a sandbox or a request can hold either: they are replaced, so the rest is not lost.
 */
const storable = (value: unknown): string =>
  JSON.stringify(value, (_key, part: unknown) => (typeof part === 'string' ? part.toWellFormed().replaceAll('\0', '\uFFFD') : part));

async function assembleMessage(chunks: ReadonlyArray<UIMessageChunk>): Promise<UIMessage | undefined> {
  if (chunks.length === 0) return undefined;
  const stream = new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  let latest: UIMessage | undefined;
  for await (const message of readUIMessageStream({ stream })) latest = message;
  return latest;
}

/**
 * The one place a turn is started, run, stopped, answered and recorded.
 *
 * A turn belongs to the server, not to the HTTP request that started it: it keeps running
 * when the browser disconnects, and the browser reads it back from the event log. Its row in
 * `turns` is the only source of truth for its state and for what it cost.
 *
 * This assumes a single API process, which is what the product runs.
 */
@Injectable()
export class TurnsService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(TurnsService.name);
  private readonly active = new Map<string, ActiveTurn>();
  /** Sends whose admission has not ended yet. */
  private readonly starting = new Set<Promise<unknown>>();
  /** The latest emergency stop and the turns it ended: one that was being admitted during it can tell, and adds itself. */
  private emergencyStop = { ended: new Set<string>() };

  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(ChatsService) private readonly chats: ChatsService,
    @Inject(TurnEvents) private readonly events: TurnEvents,
    @Inject(AGENT_RUNNER) private readonly runner: AgentRunner,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SettingsService) private readonly settings: SettingsService,
    @Inject(Availability) private readonly availability: Availability,
    @Inject(SkillsService) private readonly skills: SkillsService,
    @Inject(ProviderRegistry) private readonly providers: ProviderRegistry,
    @Inject(SandboxLifecycle) private readonly lifecycle: SandboxLifecycle,
  ) {
    // A key that is revoked, replaced or switched off must not go on being used by a turn that began with it.
    this.providers.onKeyWithdrawn((providerId) => this.stopProvider(providerId));
  }

  /** Why this model cannot take a turn right now, or null. Does not take a half-open breaker's one attempt. */
  private obstacle(settings: Settings, route: Route, candidate: AgentSelection, wanted: RouteSettings): AttemptReason | null {
    if (this.settings.offered(settings, candidate.agent.id, candidate.model.id) === undefined) return 'disabled';
    if (!routeAllows(route, candidate)) return 'not_allowed';
    if (!this.providers.enabled(candidate.provider.id)) return 'disabled';
    if (this.providers.apiKey(candidate.provider.id) === undefined) return 'not_configured';
    if (unsupportedSetting(candidate.agent.id, wanted) !== undefined) return 'unsupported_parameter';
    if (this.availability.state(availabilityKey(candidate.provider.id, candidate.model.id), settings.routing.breaker) === 'open') return 'circuit_open';
    return null;
  }

  /**
   * Chooses the model a turn runs on: the requested one, or the first of the route's fallbacks
   * that can be used. Every candidate passes the same checks: offered, allowed for the
   * operation, configured, able to take the settings, and not known to be down. Nothing has
   * been sent anywhere at this point, so moving on is always safe.
   */
  private choose(
    settings: Settings,
    route: Route,
    candidates: ReadonlyArray<AgentSelection>,
    wanted: RouteSettings,
    probe: boolean,
  ): { chosen: AgentSelection | undefined; skipped: TurnAttempt[] } {
    const skipped: TurnAttempt[] = [];
    for (const candidate of candidates) {
      let reason = this.obstacle(settings, route, candidate, wanted);
      // A half-open breaker lets one attempt through; asked last, so the slot is not taken in vain.
      if (reason === null && probe && !this.availability.admit(availabilityKey(candidate.provider.id, candidate.model.id), settings.routing.breaker)) {
        reason = 'circuit_open';
      }
      if (reason === null) return { chosen: candidate, skipped };
      skipped.push({ agentId: candidate.agent.id, modelId: candidate.model.id, result: 'skipped', reason });
    }
    return { chosen: undefined, skipped };
  }

  /** What a turn of this chat would run on right now, without starting anything. Control center only. */
  async preview(operation: OperationId, agentId: string, modelId: string, profileId: string | null): Promise<{
    requested: { agentId: string; modelId: string };
    effective: { agentId: string; modelId: string } | null;
    settings: RouteSettings & { timeoutSeconds: number; promptVersion: number | null };
    attempts: TurnAttempt[];
  }> {
    const requested = resolveSelection(agentId, modelId);
    if (requested === undefined) throw new ApiError(422, 'unsupported_selection', 'This agent cannot run this model.');
    const settings = await this.settings.read();
    const route = settings.routing.routes[operation];
    const wanted = this.wantedSettings(settings, route, requested, profileId);
    const { chosen, skipped } = route.enabled
      ? this.choose(settings, route, [requested, ...fallbacksFor(route, requested)], wanted, false)
      : { chosen: undefined, skipped: [] };
    return {
      requested: { agentId, modelId },
      effective: chosen === undefined ? null : { agentId: chosen.agent.id, modelId: chosen.model.id },
      settings: { ...wanted, timeoutSeconds: this.timeout(settings, route), promptVersion: route.promptVersion ?? settings.activePromptVersion },
      attempts: [...skipped, ...(chosen === undefined ? [] : [{ agentId: chosen.agent.id, modelId: chosen.model.id, result: 'used' as const, reason: null }])],
    };
  }

  /** A chat started from a profile runs with that profile's settings while it still names the chat's pair; otherwise the route's. */
  private wantedSettings(settings: Settings, route: Route, requested: AgentSelection, profileId: string | null): RouteSettings {
    const profile = Object.entries(settings.profiles).find(([id]) => id === profileId)?.[1];
    const applies = profile !== undefined && profile.agentId === requested.agent.id && profile.modelId === requested.model.id;
    return {
      effort: (applies ? profile.effort : null) ?? route.effort,
      maxOutputTokens: (applies ? profile.maxOutputTokens : null) ?? route.maxOutputTokens,
      providerRetries: route.providerRetries,
    };
  }

  private timeout(settings: Settings, route: Route): number {
    return Math.min(route.timeoutSeconds ?? settings.limits.maxTurnSeconds, settings.limits.maxTurnSeconds);
  }

  /**
   * Starts a turn for a user message, or returns the turn that the same request already
   * started. A repeated request never runs the agent again.
   */
  start(principal: Principal, chatId: string, message: { id: string; text: string; attachmentIds?: ReadonlyArray<string> | undefined }): Promise<TurnSummary> {
    const turn = this.admit(principal, chatId, message);
    const settled = turn.then(() => undefined, () => undefined);
    this.starting.add(settled);
    void settled.then(() => this.starting.delete(settled));
    return turn;
  }

  private async admit(
    principal: Principal,
    chatId: string,
    message: { id: string; text: string; attachmentIds?: ReadonlyArray<string> | undefined },
  ): Promise<TurnSummary> {
    const chat = await this.chats.get(principal, chatId);
    const repeated = await this.findByRequest(chatId, message.id);
    if (repeated !== undefined) return repeated;

    const unavailable = (): ApiError =>
      new ApiError(409, 'selection_unavailable', 'This chat uses an agent or model that is no longer offered.');
    const requested = resolveSelection(chat.agentId, chat.modelId);
    if (requested === undefined) throw unavailable();
    const operation: OperationId = chat.kind === 'playground' ? 'playground' : 'chat';

    const stopBefore = this.emergencyStop;
    let started: { turn: TurnSummary; plan: TurnPlan };
    // The model whose breaker this admission was let through, until the turn is recorded.
    let admitted: string | undefined;
    try {
      started = await this.database.transaction(async (client) => {
        // One admission at a time, whatever the provider: the budget is per provider but the
        // count of running turns is not, and two requests must not both take the last of either.
        await client.query(`select pg_advisory_xact_lock(hashtext('turn-admission'))`);
        // Settings cannot change while this turn is being admitted: writers hold this lock
        // exclusively. A pause or a lowered limit therefore applies to every turn admitted after it.
        await client.query(`select pg_advisory_xact_lock_shared(hashtext('settings'))`);
        // The session was checked before the wait for the first lock. Whoever ended the account's
        // sessions since then takes that lock before looking for turns to stop, so a turn is
        // either seen there or refused here.
        const signedIn = await client.query(
          `select 1 from users join auth_sessions on auth_sessions.user_id = users.id
           where users.id = $1 and users.disabled_at is null and auth_sessions.expires_at > now() limit 1`,
          [principal.userId],
        );
        if (signedIn.rowCount !== 1) throw new ApiError(401, 'not_signed_in', 'A session is required.');
        // The chat's row is locked for the length of the admission. Saving a workspace takes the
        // same lock, so a turn is never started in a sandbox that is being packed and removed.
        const workspace = await client.query<{ state: string; agentId: string; modelId: string; profileId: string | null }>(
          'select sandbox_state as state, agent_id as "agentId", model_id as "modelId", profile_id as "profileId" from chats where id = $1 for update',
          [chatId],
        );
        const locked = workspace.rows[0];
        if (locked?.state === 'saving') {
          throw new ApiError(409, 'workspace_busy', "This chat's files are being saved. Try again in a moment.");
        }
        // The chat was read before this lock was taken; its agent and model can have been changed since.
        if (locked !== undefined && (locked.agentId !== chat.agentId || locked.modelId !== chat.modelId || locked.profileId !== chat.profileId)) {
          throw new ApiError(409, 'chat_changed', "This chat's agent or model was just changed. Send the message again.");
        }
        const settings = await this.settings.read(client);
        if (settings.damaged.length > 0) {
          // A stored limit that cannot be read is not replaced by a looser one.
          throw new ApiError(503, 'settings_unreadable', 'A stored limit cannot be read, so no turn may start. An administrator must save it again.');
        }
        if (settings.paused) {
          throw new ApiError(503, 'turns_paused', 'An administrator has paused new turns. Try again later.');
        }
        const route = settings.routing.routes[operation];
        if (!route.enabled) {
          throw new ApiError(503, 'operation_disabled', 'An administrator has switched this kind of turn off. Try again later.');
        }
        const wanted = this.wantedSettings(settings, route, requested, chat.profileId);
        // The requested model first; the route's fallbacks only if it cannot be used. No credential,
        // a switched-off model or a model known to be down means that model gets no turn.
        const { chosen: selection, skipped } = this.choose(settings, route, [requested, ...fallbacksFor(route, requested)], wanted, true);
        if (selection !== undefined) admitted = availabilityKey(selection.provider.id, selection.model.id);
        if (selection === undefined) {
          switch (skipped[0]?.reason) {
            case 'not_configured':
              throw new ApiError(409, 'provider_not_configured', `${requested.provider.label} is not configured.`);
            case 'unsupported_parameter':
              throw new ApiError(409, 'unsupported_parameter', `${requested.agent.label} cannot run with the settings an administrator chose for it.`);
            case 'circuit_open':
              throw new ApiError(503, 'model_unavailable', `${requested.model.label} is not answering right now. Nothing was run; try again shortly.`);
            default:
              throw unavailable();
          }
        }
        const { limits } = settings;
        const reservation = limits.reservationMicroUsd;
        const pinned = await client.query<{ promptVersion: number | null }>(
          'select prompt_version as "promptVersion" from chats where id = $1',
          [chatId],
        );
        const promptVersion = pinned.rows[0]?.promptVersion ?? route.promptVersion ?? settings.activePromptVersion;
        const instructions = promptVersion === null ? undefined : await this.settings.promptBody(promptVersion, client);
        const totals = await client.query<{ spent: string; operationSpent: string; running: string; own: string; ownSpent: string; accountLimit: string | null }>(
          `select coalesce(sum(${CHARGE}) filter (where provider_id = $1), 0) as spent,
                  coalesce(sum(${CHARGE}) filter (where operation = $2), 0) as "operationSpent",
                  count(*) filter (where status in ${ACTIVE}) as running,
                  count(*) filter (where status in ${ACTIVE} and owner_id = $3) as own,
                  coalesce(sum(${CHARGE}) filter (where owner_id = $3), 0) as "ownSpent",
                  ${accountLimitOf('$3')} as "accountLimit"
           from turns`,
          [selection.provider.id, operation, principal.userId],
        );
        const accountLimit = readAccountLimit(totals.rows[0]?.accountLimit);
        if (accountLimit === undefined) {
          throw new ApiError(503, 'account_limit_unreadable', "This account's spending limit cannot be read, so no turn may start. An administrator must save it again.");
        }
        const spent = Number(totals.rows[0]?.spent ?? 0);
        if (spent + reservation > limits.spendLimitMicroUsd[selection.provider.id]) {
          throw new ApiError(403, 'spend_limit_reached', `The spending limit for ${selection.provider.label} has been reached.`);
        }
        if (route.budgetMicroUsd !== null && Number(totals.rows[0]?.operationSpent ?? 0) + reservation > route.budgetMicroUsd) {
          throw new ApiError(403, 'operation_budget_reached', 'The budget an administrator set for this kind of turn has been reached.');
        }
        // The account's own limit comes on top of the two above and never replaces them, so it
        // cannot let an account spend past the provider limit. The amounts are not told to the user.
        if (overAccountLimit(accountLimit, Number(totals.rows[0]?.ownSpent ?? 0), reservation)) {
          throw new ApiError(403, 'account_spend_limit_reached', 'This account has reached the spending limit an administrator set for it, so the turn was not started.');
        }
        if (Number(totals.rows[0]?.running ?? 0) >= limits.maxActiveTurns) {
          throw new ApiError(429, 'too_many_active_turns', 'Too many turns are running. Try again shortly.');
        }
        // One account does not get every place: the others would wait for as long as it kept them.
        if (Number(totals.rows[0]?.own ?? 0) >= this.config.turns.maxActivePerUser) {
          throw new ApiError(429, 'too_many_own_turns', 'You already have as many turns running as one account may. Wait for one to finish or stop it.');
        }
        // An attachment is sent with exactly one message, and only by the chat's owner.
        const attachmentIds = [...new Set(message.attachmentIds ?? [])];
        const attached = await client.query<{ id: string; name: string; mediaType: string }>(
          `update attachments set message_id = $4
           where chat_id = $1 and owner_id = $2 and id = any($3::uuid[]) and message_id is null
           returning id, name, media_type as "mediaType"`,
          [chatId, principal.userId, attachmentIds, message.id],
        );
        if (attached.rowCount !== attachmentIds.length) {
          throw new ApiError(422, 'attachment_not_found', 'An attached file is no longer available. Attach it again.');
        }
        const parts = [
          { type: 'text', text: message.text },
          ...attached.rows.map((file) => ({
            type: 'file',
            mediaType: file.mediaType,
            filename: file.name,
            url: `/api/chats/${chatId}/attachments/${file.id}`,
          })),
        ];
        await client.query(`insert into messages (chat_id, id, role, parts) values ($1, $2, 'user', $3)`, [
          chatId,
          message.id,
          storable(parts),
        ]);
        // Decided by the administrator's rules from the message itself; no model is asked.
        const resolved = await this.skills.resolveForTurn({ agentId: selection.agent.id, prompt: message.text, chatId }, client);
        const runtime: TurnRuntime = {
          operation,
          profileId: chat.profileId,
          ...wanted,
          timeoutSeconds: this.timeout(settings, route),
          promptVersion,
          skills: resolved.skills.map(({ name, version, contentHash, reason }) => ({ name, version, contentHash, reason })),
          skillsOutcome: resolved.skills.length === 0 ? 'none' : 'not_reached',
          skillsUsed: [],
          skillsRejected: resolved.rejected,
          attempts: [...skipped, { agentId: selection.agent.id, modelId: selection.model.id, result: 'used', reason: null }],
        };
        const inserted = await client.query<TurnSummary>(
          `insert into turns (chat_id, owner_id, client_request_id, status, assistant_message_id,
                              agent_id, provider_id, model_id, reserved_microusd, prompt_version,
                              operation, requested_model_id, runtime, requested_agent_id)
           values ($1, $2, $3, 'running', gen_random_uuid()::text, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           returning ${TURN_COLUMNS}`,
          [
            chatId,
            principal.userId,
            message.id,
            selection.agent.id,
            selection.provider.id,
            selection.model.id,
            reservation,
            promptVersion,
            operation,
            selection.model.id === requested.model.id ? null : requested.model.id,
            JSON.stringify(runtime),
            selection.agent.id === requested.agent.id ? null : requested.agent.id,
          ],
        );
        await client.query('update chats set updated_at = now(), sandbox_used_at = now() where id = $1', [chatId]);
        const [row] = inserted.rows;
        if (row === undefined) throw new Error('The turn was not recorded.');
        if (selection !== requested) {
          await recordAudit(client, {
            actorId: null,
            action: 'turn_routed',
            target: row.id,
            detail: {
              operation,
              requested: { agentId: requested.agent.id, providerId: requested.provider.id, modelId: requested.model.id },
              effective: { agentId: selection.agent.id, providerId: selection.provider.id, modelId: selection.model.id },
              attempts: runtime.attempts,
            },
          });
        }
        const fallbackPossible = route.maxRetries > 0 || fallbacksFor(route, requested).length > 0;
        return { turn: row, plan: { requested, selection, fallbackPossible, runtime, skills: resolved.skills, instructions, prompt: message.text } };
      });
    } catch (error) {
      // No turn came of it, so a half-open breaker's one attempt is given back.
      if (admitted !== undefined) this.availability.release(admitted);
      if (isUniqueViolation(error, 'turns_one_active_per_chat')) {
        throw new ApiError(409, 'turn_in_progress', 'This chat is already running a turn.');
      }
      // The same request arrived twice at once and the other copy won.
      const winner = isUniqueViolation(error) ? await this.findByRequest(chatId, message.id) : undefined;
      if (winner !== undefined) return winner;
      // The chat was deleted after it was looked up.
      if (isForeignKeyViolation(error)) throw new ApiError(404, 'chat_not_found', 'Chat not found.');
      throw error;
    }

    const { turn } = started;
    // Registered before its log exists: a browser that reconnects in between waits for the
    // log instead of concluding that the turn is over.
    const abort = new AbortController();
    const entry: ActiveTurn = { chatId, abort, done: Promise.resolve() };
    this.active.set(turn.id, entry);
    try {
      await this.events.open(turn.id);
    } catch {
      // Nothing has been sent to the agent, so nothing is charged.
      await this.finish(turn, chatId, [], new TurnEnded('failed', 'stream_unavailable'), undefined, { waitingMs: 0 }, 0);
      this.active.delete(turn.id);
      if (admitted !== undefined) this.availability.release(admitted);
      throw new ApiError(503, 'stream_unavailable', 'The live stream is unavailable. Nothing was run.');
    }
    // An emergency stop that ran while this turn was being admitted could not see it in the
    // list of running turns. It is stopped here instead, before anything reaches an agent.
    if (this.emergencyStop !== stopBefore) {
      this.emergencyStop.ended.add(turn.id);
      abort.abort(new TurnEnded('cancelled', 'stopped_by_admin'));
    }
    entry.done = this.run(turn, entry, started.plan);
    return turn;
  }

  private async run(turn: TurnSummary, entry: ActiveTurn, plan: TurnPlan): Promise<void> {
    const maxSeconds = plan.runtime.timeoutSeconds;
    const beganAt = Date.now();
    const beganAtMonotonic = performance.now();
    const timing: TurnTiming = { waitingMs: 0, phases: {} };
    const mark = (phase: string): void => {
      if (timing.phases !== undefined && timing.phases[phase] === undefined) timing.phases[phase] = Math.round(performance.now() - beganAtMonotonic);
    };
    const { abort, chatId } = entry;
    const chunks: UIMessageChunk[] = [];
    let persistedAt = Date.now();
    let outcome: AgentTurnOutcome | undefined;
    /** An outage after which it is not proven that the attempt did nothing. */
    let uncertain = false as boolean;
    let ended: TurnEnded | undefined;
    let sandboxId: string | undefined;
    // Set when the agent ignored a stop for longer than the grace period.
    const runner = { abandoned: false };
    // The model whose breaker let the current attempt through. Whatever way the turn ends, a
    // half-open breaker's one attempt is given back, so the model is not left refused for good.
    let attemptKey = availabilityKey(plan.selection.provider.id, plan.selection.model.id);

    // The deadline counts working time only. While the turn waits for an answer its clock is
    // stopped and a separate, fixed limit on the wait applies instead.
    let remainingMs = maxSeconds * 1000;
    let resumedAt = Date.now();
    let deadline: NodeJS.Timeout | undefined;
    const startClock = (): void => {
      resumedAt = Date.now();
      deadline = setTimeout(() => {
        abort.abort(new TurnEnded('failed', 'deadline_exceeded'));
      }, remainingMs);
    };
    const waitForAnswer = async (question: PendingQuestion): Promise<unknown> => {
      clearTimeout(deadline);
      remainingMs -= Date.now() - resumedAt;
      const askedAt = Date.now();
      // One allowance for the whole turn, so a turn cannot be kept open by asking again and again.
      const waitLimit = setTimeout(() => {
        abort.abort(new TurnEnded('failed', 'answer_timeout'));
      }, Math.max(0, this.config.turns.questionWaitSeconds * 1000 - timing.waitingMs));
      try {
        return await this.askUser(turn.id, entry, question);
      } finally {
        clearTimeout(waitLimit);
        timing.waitingMs += Date.now() - askedAt;
        startClock();
      }
    };
    startClock();

    let eventBytes = 0;
    const emit = async (chunk: UIMessageChunk): Promise<void> => {
      abort.signal.throwIfAborted();
      eventBytes += JSON.stringify(chunk).length;
      if (chunks.length >= MAX_TURN_EVENTS || eventBytes > MAX_TURN_EVENT_BYTES) {
        abort.abort(new TurnEnded('failed', 'output_limit_exceeded'));
        abort.signal.throwIfAborted();
      }
      try {
        await this.events.append(turn.id, chunk);
      } catch {
        // An agent must not keep working, and spending, where nobody can see it.
        abort.abort(new TurnEnded('failed', 'stream_unavailable'));
        abort.signal.throwIfAborted();
      }
      chunks.push(chunk);
      mark('first_event');
      if ((chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && timing.firstOutputMs === undefined) {
        timing.firstOutputMs = Date.now() - beganAt;
        mark('first_output');
      }
      if (Date.now() - persistedAt >= PERSIST_INTERVAL_MS) {
        persistedAt = Date.now();
        await this.saveAssistantMessage(chatId, turn, chunks);
      }
    };

    try {
      const state = await this.database.query<{
        sandboxId: string | null;
        agentSession: unknown;
        sandboxProviderId: string | null;
        sessionAgentId: string | null;
        sessionModelId: string | null;
      }>(
        `select sandbox_id as "sandboxId", agent_session as "agentSession", sandbox_provider_id as "sandboxProviderId",
                session_agent_id as "sessionAgentId", session_model_id as "sessionModelId"
         from chats where id = $1`,
        [chatId],
      );
      sandboxId = state.rows[0]?.sandboxId ?? undefined;
      let agentSession: unknown = state.rows[0]?.agentSession ?? undefined;
      // What the chat's sandbox can reach and whose session it holds. An attempt runs in it only
      // when all three are this attempt's own; anything else gets a new sandbox with the files.
      let bound = {
        providerId: state.rows[0]?.sandboxProviderId ?? undefined,
        agentId: state.rows[0]?.sessionAgentId ?? undefined,
        modelId: state.rows[0]?.sessionModelId ?? undefined,
      };
      // An attempt that follows a failed one never continues that one's session: the failed
      // session already holds the user's message, and continuing it would send the message twice.
      let retrying = false;
      const transcript = (): Promise<string | undefined> => this.transcript(chatId, turn);
      await emit({ type: 'start', messageId: turn.assistantMessageId });
      const attachments = await this.database.query<{ id: string; name: string; data: Buffer }>(
        `select attachments.id, attachments.name, attachments.data from attachments
         join turns on turns.chat_id = attachments.chat_id and turns.client_request_id = attachments.message_id
         where turns.id = $1 order by attachments.created_at`,
        [turn.id],
      );
      // A stop that arrived while the turn was being prepared ends it before an agent exists.
      abort.signal.throwIfAborted();
      // A stop must end the turn even if the agent driver never returns.
      const stopped = new Promise<never>((_, reject) => {
        abort.signal.addEventListener('abort', () => {
          setTimeout(() => {
            runner.abandoned = true;
            reject(new Error('The agent did not stop in time.'));
          }, STOP_GRACE_MS).unref();
        }, { once: true });
      });
      stopped.catch(() => undefined);

      let selection = plan.selection;
      for (;;) {
        const key = availabilityKey(selection.provider.id, selection.model.id);
        attemptKey = key;
        // Admission chose a provider with a credential; it can have been revoked or switched off since.
        const apiKey = this.providers.apiKey(selection.provider.id);
        if (apiKey === undefined) throw new Error('The provider is not configured.');
        entry.providerId = selection.provider.id;
        const attempt = selection;
        const sameSession =
          !retrying && agentSession !== undefined && bound.providerId === attempt.provider.id && bound.agentId === attempt.agent.id && bound.modelId === attempt.model.id;
        const running = this.runner.run({
          selection,
          apiKey,
          prompt: plan.prompt,
          instructions: plan.instructions,
          runtime: {
            effort: plan.runtime.effort ?? undefined,
            maxOutputTokens: plan.runtime.maxOutputTokens ?? undefined,
            // With somewhere else to go, the host decides about another try: an agent that would
            // repeat a failing request by itself for minutes is told not to, unless the route says how often.
            providerRetries: plan.runtime.providerRetries ?? (plan.fallbackPossible ? 0 : undefined),
            skills: plan.skills,
          },
          attachments: attachments.rows,
          sandboxId,
          agentSession: sameSession ? agentSession : undefined,
          relocate: sandboxId !== undefined && !sameSession,
          transcript,
          restore: () =>
            this.lifecycle.latest(
              chatId,
              retrying ? undefined : { agentId: attempt.agent.id, modelId: attempt.model.id, providerId: attempt.provider.id, turnId: turn.id },
            ),
          // Always: what the user is told after an outage ("nothing was changed") has to be evidence too.
          verifyUnchanged: true,
          abortSignal: abort.signal,
          emit,
          onSandbox: async (created) => {
            const saved = await this.database.query(
              `update chats set sandbox_id = $2, sandbox_provider_id = $3, sandbox_state = 'running', sandbox_used_at = now(), sandbox_error = null,
                 agent_session = null, session_agent_id = null, session_model_id = null
               where id = $1`,
              [chatId, created, attempt.provider.id],
            );
            // A sandbox nobody records would never be destroyed, so the runner is told to discard it.
            if (saved.rowCount !== 1) throw new Error('The chat no longer exists.');
            sandboxId = created;
            agentSession = undefined;
            bound = { providerId: attempt.provider.id, agentId: undefined, modelId: undefined };
          },
          onSandboxReady: (created, pooled) => {
            timing.sandboxReadyMs = Date.now() - beganAt;
            timing.sandboxCreated = created;
            timing.sandboxPooled = created && pooled === true;
            mark('sandbox_ready');
          },
          onPhase: mark,
          askUser: waitForAnswer,
        });
        running.catch(() => undefined);
        try {
          // A result that arrives as the turn is being stopped is still kept: its usage is real.
          outcome = await Promise.race([running, stopped]);
          this.availability.success(key);
          break;
        } catch (error) {
          if (!(error instanceof AgentRunFailed) || abort.signal.aborted) {
            // A stop, or a failure with no known cause, says nothing about the provider.
            this.availability.release(key);
            throw error;
          }
          // The agent process is still in the sandbox. Whatever runs next in this chat, now or on
          // a later turn, has to rejoin it; starting a second one beside it would fail.
          if (error.agentSession !== undefined) {
            agentSession = error.agentSession;
            bound = { ...bound, agentId: attempt.agent.id, modelId: attempt.model.id };
            await this.database
              .query('update chats set agent_session = $2, session_agent_id = $3, session_model_id = $4 where id = $1', [
                chatId,
                JSON.stringify(error.agentSession),
                attempt.agent.id,
                attempt.model.id,
              ])
              .catch(() => undefined);
          }
          if (error.kind !== 'provider_unavailable') {
            this.availability.release(key);
            throw error;
          }
          this.availability.failure(key, (await this.settings.read()).routing.breaker);
          // Another attempt is made only on positive evidence, all of it, that this one did
          // nothing: the provider answered with an outage; the agent's own event stream was
          // watched and carried nothing a model produces; the turn's log holds nothing but its
          // framing; and the workspace was compared before and after and is the same. A quiet
          // stream and an unchanged workspace are each necessary and neither is proof: a missing
          // or negative answer to any of them leaves what happened uncertain, and then nothing is
          // run again. The turn ends, keeps what it has, and the user decides how to continue.
          const silent = chunks.every((chunk) => chunk.type === 'start' || chunk.type === 'start-step' || chunk.type === 'finish-step');
          const proven = silent && error.workspaceUnchanged === true && error.noModelOutput === true;
          if (!proven) {
            uncertain = true;
            throw error;
          }
          const next = await this.nextAttempt(turn.id, chatId, plan, selection, error.providerStatus);
          if (next === undefined) throw error;
          selection = next;
          retrying = true;
        }
      }
      await emit({ type: 'finish' });
    } catch (error) {
      const reason: unknown = abort.signal.reason;
      const unavailable = error instanceof AgentRunFailed && error.kind === 'provider_unavailable';
      const code = unavailable ? (uncertain ? 'continuation_required' : 'provider_unavailable') : error instanceof WorkspaceUnavailable ? 'workspace_unavailable' : 'agent_failed';
      ended = reason instanceof TurnEnded ? reason : new TurnEnded('failed', code);
      if (error instanceof WorkspaceUnavailable) {
        await this.database.query('update chats set sandbox_error = $2 where id = $1', [chatId, error.problem.slice(0, 60)]).catch(() => undefined);
      }
      if (unavailable) {
        const last = plan.runtime.attempts.findLast((attempt) => attempt.result === 'used');
        if (last !== undefined) Object.assign(last, { result: 'failed', reason: 'provider_unavailable', ...(error.providerStatus === undefined ? {} : { providerStatus: error.providerStatus }) });
      }
      if (!(reason instanceof TurnEnded)) {
        // Agent and driver errors can quote request headers, so only the error type is logged.
        this.logger.warn(`Turn ${turn.id} failed: ${error instanceof Error ? error.name : 'unknown error'}`);
      }
    } finally {
      clearTimeout(deadline);
      // Does nothing after a success or a counted failure; matters when the turn ended before or between attempts.
      this.availability.release(attemptKey);
    }

    if (runner.abandoned && sandboxId !== undefined) await this.discardSandbox(chatId, sandboxId);
    // The adapter writes a turn's skills into the sandbox before it opens the agent's stream.
    if (plan.skills.length > 0 && timing.phases?.['stream_open'] !== undefined) plan.runtime.skillsOutcome = 'provisioned';
    plan.runtime.skillsUsed = skillsUsedBy(
      plan.runtime.skills.map((skill) => skill.name),
      chunks.filter((chunk) => chunk.type === 'tool-input-available'),
    );
    // The turn stays registered until it is recorded, so a stop that arrives now waits for the record.
    await this.finish(turn, chatId, chunks, ended, outcome, timing, undefined, plan.runtime);
    await this.closeLog(turn.id, ended);
    this.active.delete(turn.id);
  }

  /**
   * Decides what a turn does after the provider answered an attempt with an outage, before
   * anything was produced: the same model once more, the next fallback, or nothing.
   *
   * It goes through admission again, under the same locks: the next model must be offered,
   * allowed, configured and not known to be down, new turns must not be paused, and the provider
   * limit and the account's own limit must have room for a second reservation. The attempt that is given up keeps its
   * reservation as a charge of its own, because its request did reach the provider.
   */
  private async nextAttempt(turnId: string, chatId: string, plan: TurnPlan, failed: AgentSelection, providerStatus: number | undefined): Promise<AgentSelection | undefined> {
    const { attempts } = plan.runtime;
    const current = attempts.findLast((attempt) => attempt.result === 'used');
    if (current !== undefined) {
      Object.assign(current, { result: 'failed', reason: 'provider_unavailable', ...(providerStatus === undefined ? {} : { providerStatus }) });
    }
    const failures = (pair: AgentSelection): number =>
      attempts.filter((attempt) => attempt.result === 'failed' && attempt.modelId === pair.model.id && attempt.agentId === pair.agent.id).length;
    return this.database.transaction(async (client) => {
      await client.query(`select pg_advisory_xact_lock(hashtext('turn-admission'))`);
      await client.query(`select pg_advisory_xact_lock_shared(hashtext('settings'))`);
      const settings = await this.settings.read(client);
      const route = settings.routing.routes[plan.runtime.operation];
      if (settings.damaged.length > 0 || settings.paused || !route.enabled) return undefined;
      const candidates = [
        ...(failures(failed) <= route.maxRetries ? [failed] : []),
        ...[plan.requested, ...fallbacksFor(route, plan.requested)].filter((candidate) => failures(candidate) === 0),
      ];
      const { chosen, skipped } = this.choose(settings, route, candidates, plan.runtime, true);
      if (chosen === undefined) return undefined;
      const owner = '(select owner_id from turns where id = $2)';
      const totals = await client.query<{ spent: string; operationSpent: string; reserved: string; ownSpent: string; accountLimit: string | null }>(
        `select coalesce(sum(${CHARGE}) filter (where provider_id = $1), 0) as spent,
                coalesce(sum(${CHARGE}) filter (where operation = $3), 0) as "operationSpent",
                coalesce(max(reserved_microusd) filter (where id = $2), 0) as reserved,
                coalesce(sum(${CHARGE}) filter (where owner_id = ${owner}), 0) as "ownSpent",
                ${accountLimitOf(owner)} as "accountLimit"
         from turns`,
        [chosen.provider.id, turnId, plan.runtime.operation],
      );
      const reserved = Number(totals.rows[0]?.reserved ?? 0);
      const accountLimit = readAccountLimit(totals.rows[0]?.accountLimit);
      // The turn's own reservation is already in the sums; the new attempt needs a second one,
      // within the provider's limit, the operation's own budget and the account's own limit.
      // An account limit that cannot be read allows no further attempt.
      if (
        Number(totals.rows[0]?.spent ?? 0) + reserved > settings.limits.spendLimitMicroUsd[chosen.provider.id] ||
        (route.budgetMicroUsd !== null && Number(totals.rows[0]?.operationSpent ?? 0) + reserved > route.budgetMicroUsd) ||
        accountLimit === undefined ||
        overAccountLimit(accountLimit, Number(totals.rows[0]?.ownSpent ?? 0), reserved)
      ) {
        this.availability.release(availabilityKey(chosen.provider.id, chosen.model.id));
        return undefined;
      }
      attempts.push(...skipped, { agentId: chosen.agent.id, modelId: chosen.model.id, result: 'used', reason: null });
      if (chosen.agent.id !== failed.agent.id) {
        // Which skills an agent gets depends on the agent, so they are chosen again for the new one.
        const resolved = await this.skills.resolveForTurn({ agentId: chosen.agent.id, prompt: plan.prompt, chatId }, client);
        plan.skills = resolved.skills;
        plan.runtime.skills = resolved.skills.map(({ name, version, contentHash, reason }) => ({ name, version, contentHash, reason }));
        plan.runtime.skillsOutcome = resolved.skills.length === 0 ? 'none' : 'not_reached';
        plan.runtime.skillsRejected = resolved.rejected;
      }
      await client.query(
        `update turns set abandoned_microusd = abandoned_microusd + reserved_microusd, agent_id = $2, provider_id = $3, model_id = $4,
           requested_model_id = $5, requested_agent_id = $6, runtime = $7
         where id = $1`,
        [
          turnId,
          chosen.agent.id,
          chosen.provider.id,
          chosen.model.id,
          chosen.model.id === plan.requested.model.id ? null : plan.requested.model.id,
          chosen.agent.id === plan.requested.agent.id ? null : plan.requested.agent.id,
          JSON.stringify(plan.runtime),
        ],
      );
      await recordAudit(client, {
        actorId: null,
        action: 'turn_routed',
        target: turnId,
        detail: {
          operation: plan.runtime.operation,
          requested: { agentId: plan.requested.agent.id, providerId: plan.requested.provider.id, modelId: plan.requested.model.id },
          effective: { agentId: chosen.agent.id, providerId: chosen.provider.id, modelId: chosen.model.id },
          attempts,
        },
      });
      return chosen;
    });
  }

  /**
   * An agent that ignored a stop may still be running, with a credential rule in place. Its
   * sandbox is removed, rule and all, and the chat starts a fresh one on its next turn, so
   * nothing the old agent does later can touch a newer turn.
   */
  private async discardSandbox(chatId: string, sandboxId: string): Promise<void> {
    try {
      await this.database.query(
        `update chats set sandbox_id = null, agent_session = null, session_agent_id = null, session_model_id = null, sandbox_provider_id = null,
           sandbox_state = case when exists (select 1 from workspace_snapshots where chat_id = $1) then 'stopped' else 'none' end
         where id = $1 and sandbox_id = $2`,
        [chatId, sandboxId],
      );
      await this.runner.destroySandbox(sandboxId);
    } catch {
      this.logger.error(`Sandbox ${sandboxId} could not be removed after its agent ignored a stop.`);
      await this.runner.revokeCredentials(sandboxId).catch(() => {
        this.logger.error(`The credential of sandbox ${sandboxId} could not be revoked.`);
      });
    }
  }

  /**
   * Saves what a turn produced and its final state. The state is retried, because a turn left
   * marked as running would block its chat and hold its reservation until the API restarts.
   */
  private async finish(
    turn: TurnSummary,
    chatId: string,
    chunks: ReadonlyArray<UIMessageChunk>,
    ended: TurnEnded | undefined,
    outcome: AgentTurnOutcome | undefined,
    timing: TurnTiming,
    chargeMicroUsd?: number,
    runtime?: TurnRuntime,
  ): Promise<void> {
    try {
      await this.saveAssistantMessage(chatId, turn, chunks);
    } catch (error) {
      this.logger.error(`The reply of turn ${turn.id} could not be saved: ${error instanceof Error ? error.name : 'unknown error'}`);
    }
    for (let attempt = 1; attempt <= RECORD_ATTEMPTS; attempt += 1) {
      try {
        await this.record(turn.id, chatId, ended, outcome, timing, chargeMicroUsd, runtime);
        return;
      } catch (error) {
        this.logger.error(`Turn ${turn.id} could not be recorded (attempt ${attempt}): ${error instanceof Error ? error.name : 'unknown error'}`);
        if (attempt < RECORD_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, attempt * 500));
      }
    }
  }

  /** Writes the final state of a turn and what it is charged. */
  private async record(
    turnId: string,
    chatId: string,
    ended: TurnEnded | undefined,
    outcome: AgentTurnOutcome | undefined,
    timing: TurnTiming,
    chargeMicroUsd?: number,
    runtime?: TurnRuntime,
  ): Promise<void> {
    const usage = outcome?.usage;
    const row = await this.database.query<{ modelId: string; agentId: string; reserved: string }>(
      `select model_id as "modelId", agent_id as "agentId", reserved_microusd as reserved from turns where id = $1`,
      [turnId],
    );
    const selection = row.rows[0] === undefined ? undefined : resolveSelection(row.rows[0].agentId, row.rows[0].modelId);
    const reserved = Number(row.rows[0]?.reserved ?? 0);
    // Priced from what the agent reported. The report comes from inside the sandbox, so it is
    // kept as information and never lowers what the turn is charged against the limit.
    const usageCost = usage !== undefined && selection !== undefined ? costMicroUsd(selection.model.pricing, usage) : null;
    const charged = chargeMicroUsd ?? Math.max(usageCost ?? 0, reserved);
    await this.database.query(
      `update turns set status = $2, error_code = $3, pending_question = null, finished_at = now(),
         input_tokens = $4, output_tokens = $5, cache_read_tokens = $6, cache_write_tokens = $7,
         reported_cost_microusd = $8, charged_microusd = $9, pricing_version = $10, usage_cost_microusd = $11,
         sandbox_ready_ms = $12, sandbox_created = $13, first_output_ms = $14, waiting_ms = $15,
         sandbox_pooled = $16, phase_ms = $17, runtime = coalesce($18, runtime)
       where id = $1`,
      [
        turnId,
        ended?.status ?? 'completed',
        ended?.code ?? null,
        usage?.inputTokens ?? null,
        usage?.outputTokens ?? null,
        usage?.cacheReadTokens ?? null,
        usage?.cacheWriteTokens ?? null,
        outcome?.reportedCostMicroUsd ?? null,
        charged,
        PRICING_VERSION,
        usageCost,
        timing.sandboxReadyMs ?? null,
        timing.sandboxCreated ?? null,
        timing.firstOutputMs ?? null,
        Math.round(timing.waitingMs),
        timing.sandboxPooled ?? null,
        timing.phases === undefined || Object.keys(timing.phases).length === 0 ? null : JSON.stringify(timing.phases),
        runtime === undefined ? null : JSON.stringify(runtime),
      ],
    );
    if (outcome !== undefined) {
      // The session belongs to the agent and model that ran the turn, which a fallback may have changed.
      await this.database.query(
        `update chats set agent_session = $2, session_agent_id = $3, session_model_id = $4, updated_at = now(), sandbox_used_at = now()
         where id = $1 and sandbox_id is not null`,
        [chatId, JSON.stringify(outcome.agentSession ?? null), row.rows[0]?.agentId ?? null, row.rows[0]?.modelId ?? null],
      );
    } else {
      await this.database.query('update chats set sandbox_used_at = now() where id = $1 and sandbox_id is not null', [chatId]);
    }
  }

  /**
   * The chat's earlier messages as plain text, for an agent session that starts without them:
   * who said what, text only, the most recent part when it is long. Tool calls, reasoning and
   * attachments are left out; the files are in the workspace. Undefined when nothing was said yet.
   */
  private async transcript(chatId: string, turn: TurnSummary): Promise<string | undefined> {
    const { rows } = await this.database.query<{ role: string; parts: Array<{ type?: string; text?: string }> }>(
      `select role, parts from (
         select role, parts, position from messages
         where chat_id = $1 and id <> $2 and id <> (select client_request_id from turns where id = $3)
         order by position desc limit $4
       ) recent order by position`,
      [chatId, turn.assistantMessageId, turn.id, TRANSCRIPT_MESSAGES],
    );
    const lines = rows
      .map(({ role, parts }) => {
        const said = parts.filter((part) => part.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n').trim();
        return said === '' ? undefined : `[${role === 'user' ? 'User' : 'Assistant'}]\n${said}`;
      })
      .filter((line) => line !== undefined);
    if (lines.length === 0) return undefined;
    const whole = lines.join('\n\n');
    return whole.length <= TRANSCRIPT_CHARACTERS ? whole : `[Earlier messages were left out.]\n\n${whole.slice(-TRANSCRIPT_CHARACTERS)}`;
  }

  private async saveAssistantMessage(chatId: string, turn: TurnSummary, chunks: ReadonlyArray<UIMessageChunk>): Promise<void> {
    const message = await assembleMessage(chunks);
    if (message === undefined || message.parts.length === 0) return;
    await this.database.query(
      `insert into messages (chat_id, id, role, parts, metadata)
       select $1, $2, 'assistant', $3, $4 where exists (select 1 from chats where id = $1)
       on conflict (chat_id, id) do update set parts = excluded.parts`,
      [chatId, turn.assistantMessageId, storable(message.parts), JSON.stringify({ turnId: turn.id })],
    );
  }

  /** Tells readers how the turn ended. Delivery is best effort: the database already has the result. */
  private async closeLog(turnId: string, ended: TurnEnded | undefined): Promise<void> {
    try {
      if (ended?.status === 'cancelled') {
        await this.events.append(turnId, { type: 'abort' });
      } else if (ended !== undefined) {
        const errorText = USER_MESSAGES[ended.code ?? ''] ?? USER_MESSAGES['agent_failed'] ?? '';
        await this.events.append(turnId, { type: 'error', errorText });
      }
      await this.events.end(turnId);
    } catch {
      this.logger.warn(`The event log of turn ${turnId} could not be closed.`);
    }
  }

  private async askUser(turnId: string, entry: ActiveTurn, question: PendingQuestion): Promise<unknown> {
    await this.database.query(
      `update turns set status = 'awaiting_answer', pending_question = $2 where id = $1 and status = 'running'`,
      [turnId, storable(question)],
    );
    entry.abort.signal.throwIfAborted();
    // Registered only once the question is stored, so an answer is never accepted before it.
    return new Promise<unknown>((resolve, reject) => {
      entry.answer = { toolCallId: question.toolCallId, resolve };
      entry.abort.signal.addEventListener('abort', () => {
        reject(entry.abort.signal.reason as Error);
      }, { once: true });
    });
  }

  /** Delivers the user's answer to the waiting agent. Only the first answer to a question counts. */
  async answer(principal: Principal, chatId: string, turnId: string, input: { toolCallId: string; output: unknown }): Promise<void> {
    await this.requireTurn(principal, chatId, turnId);
    const entry = this.active.get(turnId);
    const waiting = entry?.answer;
    if (entry === undefined || waiting?.toolCallId !== input.toolCallId) {
      throw new ApiError(409, 'no_pending_question', 'This question is not waiting for an answer.');
    }
    // Taken before anything is awaited: a second answer finds nothing waiting.
    delete entry.answer;
    try {
      await this.database.query(
        `update turns set status = 'running', pending_question = null where id = $1 and status = 'awaiting_answer'`,
        [turnId],
      );
    } catch (error) {
      entry.answer = waiting;
      throw error;
    }
    waiting.resolve(input.output);
  }

  /** Stops a running turn and waits until what it produced has been saved. */
  async stop(principal: Principal, chatId: string, turnId: string): Promise<void> {
    await this.requireTurn(principal, chatId, turnId);
    await this.end(turnId, new TurnEnded('cancelled', null));
  }

  /** A turn is reachable only through its own chat and only by its owner. */
  private async requireTurn(principal: Principal, chatId: string, turnId: string): Promise<void> {
    const owned = UUID.test(turnId) && UUID.test(chatId)
      ? await this.database.query('select 1 from turns where id = $1 and chat_id = $2 and owner_id = $3', [
          turnId,
          chatId,
          principal.userId,
        ])
      : undefined;
    if (owned?.rowCount !== 1) throw new ApiError(404, 'turn_not_found', 'Turn not found.');
  }

  /** Stops every running turn. Returns how many there were. Used by the control center's emergency stop. */
  async stopAll(): Promise<number> {
    const stop = { ended: new Set(this.active.keys()) };
    this.emergencyStop = stop;
    const starting = Promise.all(this.starting);
    await Promise.all([...stop.ended].map((turnId) => this.end(turnId, new TurnEnded('cancelled', 'stopped_by_admin'))));
    // A turn that is being admitted ends itself. It is waited for so that it is counted, but not
    // for long: a stop must not hang on an admission that does.
    await Promise.race([starting, new Promise((resolve) => setTimeout(resolve, ADMISSION_WAIT_MS).unref())]);
    return stop.ended.size;
  }

  /** Stops one turn, whoever owns it. Returns false when it is not running. Control center only. */
  async stopAny(turnId: string): Promise<boolean> {
    if (!this.active.has(turnId)) return false;
    await this.end(turnId, new TurnEnded('cancelled', 'stopped_by_admin'));
    return true;
  }

  /** What each turn of the caller's chat used and how long it took. */
  async usage(principal: Principal, chatId: string): Promise<TurnUsage[]> {
    await this.chats.get(principal, chatId);
    const { rows } = await this.database.query<TurnUsage>(
      `select ${TURN_USAGE_COLUMNS} from turns where chat_id = $1 and owner_id = $2 order by started_at`,
      [chatId, principal.userId],
    );
    return rows;
  }

  /** Stops the turns running on a provider's key, and returns once each has given its credential back. */
  private async stopProvider(providerId: string): Promise<void> {
    const running = [...this.active].filter(([, entry]) => entry.providerId === providerId);
    await Promise.all(running.map(([turnId]) => this.end(turnId, new TurnEnded('cancelled', 'provider_key_withdrawn'))));
  }

  /** Stops whatever the chat is running. Used before a chat is deleted. */
  async stopChat(chatId: string): Promise<void> {
    const running = [...this.active].filter(([, entry]) => entry.chatId === chatId);
    await Promise.all(running.map(([turnId]) => this.end(turnId, new TurnEnded('cancelled', null))));
  }

  private async end(turnId: string, reason: TurnEnded): Promise<void> {
    const entry = this.active.get(turnId);
    if (entry === undefined) return;
    entry.abort.abort(reason);
    await entry.done;
  }

  /** The turn a chat is running right now, if any. */
  async activeTurn(principal: Principal, chatId: string): Promise<TurnSummary | undefined> {
    await this.chats.get(principal, chatId);
    const { rows } = await this.database.query<TurnSummary>(
      `select ${TURN_COLUMNS} from turns where chat_id = $1 and status in ${ACTIVE}`,
      [chatId],
    );
    return rows[0];
  }

  /** Follows a turn's events from the beginning. */
  read(turnId: string, abortSignal: AbortSignal): AsyncGenerator<UIMessageChunk> {
    return this.events.read(turnId, abortSignal, () => this.active.has(turnId));
  }

  private async findByRequest(chatId: string, clientRequestId: string): Promise<TurnSummary | undefined> {
    const { rows } = await this.database.query<TurnSummary>(
      `select ${TURN_COLUMNS} from turns where chat_id = $1 and client_request_id = $2`,
      [chatId, clientRequestId],
    );
    return rows[0];
  }

  /**
   * A turn still marked as running when the API starts has lost its process. It is reported
   * as interrupted and charged its reservation; it is never run again automatically.
   */
  async onApplicationBootstrap(): Promise<void> {
    const { rows } = await this.database.query<{ id: string; sandboxId: string | null }>(
      `update turns set status = 'interrupted', error_code = 'api_stopping', pending_question = null,
         finished_at = now(), charged_microusd = turns.reserved_microusd, pricing_version = $1
       from turns as before left join chats on chats.id = before.chat_id
       where turns.id = before.id and before.status in ${ACTIVE}
       returning turns.id, chats.sandbox_id as "sandboxId"`,
      [PRICING_VERSION],
    );
    // The logs can only be closed once Redis is connected, which happens in the background.
    if (rows.length > 0) await this.events.whenReady(5000);
    for (const { id, sandboxId } of rows) {
      await this.closeLog(id, new TurnEnded('interrupted', 'api_stopping'));
      if (sandboxId !== null) {
        await this.runner.revokeCredentials(sandboxId).catch(() => {
          this.logger.warn(`The credential of sandbox ${sandboxId} could not be revoked.`);
        });
      }
    }
    if (rows.length > 0) this.logger.warn(`Marked ${rows.length} unfinished turn(s) as interrupted.`);
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all(
      [...this.active.keys()].map((turnId) => this.end(turnId, new TurnEnded('interrupted', 'api_stopping'))),
    );
  }
}
