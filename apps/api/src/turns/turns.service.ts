import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai';
import { costMicroUsd, PRICING_VERSION, resolveSelection } from '../agents/catalog.js';
import type { Principal } from '../auth/principal.js';
import { ChatsService } from '../chats/chats.service.js';
import { ApiError } from '../common/api-error.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { Database, isForeignKeyViolation, isUniqueViolation } from '../database/database.js';
import { SettingsService } from '../settings/settings.service.js';
import {
  AGENT_RUNNER,
  type AgentRunner,
  type AgentTurnOutcome,
  type AgentTurnRequest,
  type PendingQuestion,
} from './agent-runner.js';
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
  turns.sandbox_pooled as "sandboxPooled", turns.phase_ms as "phaseMs"`;

const TURN_COLUMNS = `id, status, assistant_message_id as "assistantMessageId",
  pending_question as "pendingQuestion", error_code as "errorCode"`;
const ACTIVE = `('running', 'awaiting_answer')`;
const PERSIST_INTERVAL_MS = 2000;
/** How long a stopped agent gets to wind down before the turn is recorded without it. */
const STOP_GRACE_MS = 15_000;
const RECORD_ATTEMPTS = 5;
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
};

interface ActiveTurn {
  chatId: string;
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
  /** Counts emergency stops, so a turn that was being admitted during one can tell. */
  private emergencyStops = 0;

  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(ChatsService) private readonly chats: ChatsService,
    @Inject(TurnEvents) private readonly events: TurnEvents,
    @Inject(AGENT_RUNNER) private readonly runner: AgentRunner,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SettingsService) private readonly settings: SettingsService,
  ) {}

  /**
   * Starts a turn for a user message, or returns the turn that the same request already
   * started. A repeated request never runs the agent again.
   */
  async start(
    principal: Principal,
    chatId: string,
    message: { id: string; text: string; attachmentIds?: ReadonlyArray<string> | undefined },
  ): Promise<TurnSummary> {
    const chat = await this.chats.get(principal, chatId);
    const repeated = await this.findByRequest(chatId, message.id);
    if (repeated !== undefined) return repeated;

    const unavailable = (): ApiError =>
      new ApiError(409, 'selection_unavailable', 'This chat uses an agent or model that is no longer offered.');
    const selection = resolveSelection(chat.agentId, chat.modelId);
    if (selection === undefined) throw unavailable();
    const provider = this.config.providers[selection.provider.id];
    // No credential means no turn. There is no fallback to another provider or another key.
    if (provider.apiKey === undefined) {
      throw new ApiError(409, 'provider_not_configured', `${selection.provider.label} is not configured.`);
    }
    const apiKey = provider.apiKey;

    const stopsBefore = this.emergencyStops;
    let started: { turn: TurnSummary; instructions: string | undefined; maxSeconds: number };
    try {
      started = await this.database.transaction(async (client) => {
        // One admission at a time, whatever the provider: the budget is per provider but the
        // count of running turns is not, and two requests must not both take the last of either.
        await client.query(`select pg_advisory_xact_lock(hashtext('turn-admission'))`);
        // Settings cannot change while this turn is being admitted: writers hold this lock
        // exclusively. A pause or a lowered limit therefore applies to every turn admitted after it.
        await client.query(`select pg_advisory_xact_lock_shared(hashtext('settings'))`);
        const settings = await this.settings.read(client);
        if (settings.damaged.length > 0) {
          // A stored limit that cannot be read is not replaced by a looser one.
          throw new ApiError(503, 'settings_unreadable', 'A stored limit cannot be read, so no turn may start. An administrator must save it again.');
        }
        if (settings.paused) {
          throw new ApiError(503, 'turns_paused', 'An administrator has paused new turns. Try again later.');
        }
        if (this.settings.offered(settings, chat.agentId, chat.modelId) === undefined) throw unavailable();
        const { limits } = settings;
        const reservation = limits.reservationMicroUsd;
        const pinned = await client.query<{ promptVersion: number | null }>(
          'select prompt_version as "promptVersion" from chats where id = $1',
          [chatId],
        );
        const promptVersion = pinned.rows[0]?.promptVersion ?? settings.activePromptVersion;
        const instructions = promptVersion === null ? undefined : await this.settings.promptBody(promptVersion, client);
        const totals = await client.query<{ spent: string; running: string }>(
          `select coalesce(sum(coalesce(charged_microusd, reserved_microusd)) filter (where provider_id = $1), 0) as spent,
                  count(*) filter (where status in ${ACTIVE}) as running
           from turns`,
          [selection.provider.id],
        );
        const spent = Number(totals.rows[0]?.spent ?? 0);
        if (spent + reservation > limits.spendLimitMicroUsd[selection.provider.id]) {
          throw new ApiError(403, 'spend_limit_reached', `The spending limit for ${selection.provider.label} has been reached.`);
        }
        if (Number(totals.rows[0]?.running ?? 0) >= limits.maxActiveTurns) {
          throw new ApiError(429, 'too_many_active_turns', 'Too many turns are running. Try again shortly.');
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
          JSON.stringify(parts),
        ]);
        const inserted = await client.query<TurnSummary>(
          `insert into turns (chat_id, owner_id, client_request_id, status, assistant_message_id,
                              agent_id, provider_id, model_id, reserved_microusd, prompt_version)
           values ($1, $2, $3, 'running', gen_random_uuid()::text, $4, $5, $6, $7, $8)
           returning ${TURN_COLUMNS}`,
          [chatId, principal.userId, message.id, selection.agent.id, selection.provider.id, selection.model.id, reservation, promptVersion],
        );
        await client.query('update chats set updated_at = now() where id = $1', [chatId]);
        const [row] = inserted.rows;
        if (row === undefined) throw new Error('The turn was not recorded.');
        return { turn: row, instructions, maxSeconds: limits.maxTurnSeconds };
      });
    } catch (error) {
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
      throw new ApiError(503, 'stream_unavailable', 'The live stream is unavailable. Nothing was run.');
    }
    // An emergency stop that ran while this turn was being admitted could not see it in the
    // list of running turns. It is stopped here instead, before anything reaches an agent.
    if (this.emergencyStops !== stopsBefore) abort.abort(new TurnEnded('cancelled', 'stopped_by_admin'));
    entry.done = this.run(turn, entry, started.maxSeconds, {
      selection,
      apiKey,
      prompt: message.text,
      instructions: started.instructions,
    });
    return turn;
  }

  private async run(
    turn: TurnSummary,
    entry: ActiveTurn,
    maxSeconds: number,
    input: Pick<AgentTurnRequest, 'selection' | 'apiKey' | 'prompt' | 'instructions'>,
  ): Promise<void> {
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
    let ended: TurnEnded | undefined;
    let sandboxId: string | undefined;
    // Set when the agent ignored a stop for longer than the grace period.
    const runner = { abandoned: false };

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
      const state = await this.database.query<{ sandboxId: string | null; agentSession: unknown }>(
        'select sandbox_id as "sandboxId", agent_session as "agentSession" from chats where id = $1',
        [chatId],
      );
      sandboxId = state.rows[0]?.sandboxId ?? undefined;
      await emit({ type: 'start', messageId: turn.assistantMessageId });
      const attachments = await this.database.query<{ id: string; name: string; data: Buffer }>(
        `select attachments.id, attachments.name, attachments.data from attachments
         join turns on turns.chat_id = attachments.chat_id and turns.client_request_id = attachments.message_id
         where turns.id = $1 order by attachments.created_at`,
        [turn.id],
      );
      // A stop that arrived while the turn was being prepared ends it before an agent exists.
      abort.signal.throwIfAborted();
      const running = this.runner.run({
        ...input,
        attachments: attachments.rows,
        sandboxId,
        agentSession: state.rows[0]?.agentSession ?? undefined,
        abortSignal: abort.signal,
        emit,
        onSandbox: async (created) => {
          const saved = await this.database.query('update chats set sandbox_id = $2 where id = $1', [chatId, created]);
          // A sandbox nobody records would never be destroyed, so the runner is told to discard it.
          if (saved.rowCount !== 1) throw new Error('The chat no longer exists.');
          sandboxId = created;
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
      // A result that arrives as the turn is being stopped is still kept: its usage is real.
      outcome = await Promise.race([running, stopped]);
      await emit({ type: 'finish' });
    } catch (error) {
      const reason: unknown = abort.signal.reason;
      ended = reason instanceof TurnEnded ? reason : new TurnEnded('failed', 'agent_failed');
      if (!(reason instanceof TurnEnded)) {
        // Agent and driver errors can quote request headers, so only the error type is logged.
        this.logger.warn(`Turn ${turn.id} failed: ${error instanceof Error ? error.name : 'unknown error'}`);
      }
    } finally {
      clearTimeout(deadline);
    }

    if (runner.abandoned && sandboxId !== undefined) await this.discardSandbox(chatId, sandboxId);
    // The turn stays registered until it is recorded, so a stop that arrives now waits for the record.
    await this.finish(turn, chatId, chunks, ended, outcome, timing);
    await this.closeLog(turn.id, ended);
    this.active.delete(turn.id);
  }

  /**
   * An agent that ignored a stop may still be running, with a credential rule in place. Its
   * sandbox is removed, rule and all, and the chat starts a fresh one on its next turn, so
   * nothing the old agent does later can touch a newer turn.
   */
  private async discardSandbox(chatId: string, sandboxId: string): Promise<void> {
    try {
      await this.database.query(
        'update chats set sandbox_id = null, agent_session = null where id = $1 and sandbox_id = $2',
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
  ): Promise<void> {
    try {
      await this.saveAssistantMessage(chatId, turn, chunks);
    } catch (error) {
      this.logger.error(`The reply of turn ${turn.id} could not be saved: ${error instanceof Error ? error.name : 'unknown error'}`);
    }
    for (let attempt = 1; attempt <= RECORD_ATTEMPTS; attempt += 1) {
      try {
        await this.record(turn.id, chatId, ended, outcome, timing, chargeMicroUsd);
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
         sandbox_pooled = $16, phase_ms = $17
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
      ],
    );
    if (outcome !== undefined) {
      await this.database.query('update chats set agent_session = $2, updated_at = now() where id = $1', [
        chatId,
        JSON.stringify(outcome.agentSession ?? null),
      ]);
    }
  }

  private async saveAssistantMessage(chatId: string, turn: TurnSummary, chunks: ReadonlyArray<UIMessageChunk>): Promise<void> {
    const message = await assembleMessage(chunks);
    if (message === undefined || message.parts.length === 0) return;
    await this.database.query(
      `insert into messages (chat_id, id, role, parts, metadata)
       select $1, $2, 'assistant', $3, $4 where exists (select 1 from chats where id = $1)
       on conflict (chat_id, id) do update set parts = excluded.parts`,
      [chatId, turn.assistantMessageId, JSON.stringify(message.parts), JSON.stringify({ turnId: turn.id })],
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
      [turnId, JSON.stringify(question)],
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
    this.emergencyStops += 1;
    const running = [...this.active.keys()];
    await Promise.all(running.map((turnId) => this.end(turnId, new TurnEnded('cancelled', 'stopped_by_admin'))));
    return running.length;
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
