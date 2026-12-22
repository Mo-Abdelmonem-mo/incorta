import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { SandboxApiException } from '@alibaba-group/opensandbox';
import { type AgentId, AGENTS } from '../agents/catalog.js';
import { ApiError } from '../common/api-error.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { Database } from '../database/database.js';
import { exportAgentSession, inspectSessionArchive, nativeSessionId, type SavedAgentSession, SESSION_FORMAT } from './agent-session-archive.js';
import type { OpenSandboxSession } from './opensandbox-session.js';
import { OpenSandboxService } from './opensandbox.service.js';
import { SnapshotStore, SnapshotStoreError } from './snapshot-store.js';
import { ARCHIVE_FORMAT, type ArchiveProblem, exportWorkspace, inspectArchive, WorkspaceArchiveError } from './workspace-archive.js';

const SWEEP_MS = 60_000;
/** Chats stopped per sweep, so one sweep cannot hold the API for long. */
const STOPS_PER_SWEEP = 3;
/** Saved workspaces kept per chat: the newest, and the one before it in case the newest cannot be read. */
const SNAPSHOTS_KEPT = 2;
const TOUCH_EVERY_MS = 30_000;
/** Queued removals tried per sweep. */
const REMOVALS_PER_SWEEP = 50;
/** Removals that may fail in one pass before it gives up: the store is probably not answering, and each one can wait for its timeout. */
const FAILURES_PER_PASS = 10;
/** How long a removal that failed is left alone, so that the ones queued after it get their turn. */
const REMOVAL_RETRY_MS = 600_000;
/** How often the store is searched for objects that no record knows of. */
const RECONCILE_MS = 3_600_000;
/** Keys looked at in one such search; a larger store is gone through over several sweeps. */
const RECONCILE_KEYS = 5_000;
/** An object younger than this is never removed as unknown: it may be a save that has not been recorded yet. */
const ORPHAN_AGE_MS = 3_600_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The keys a save makes, and nothing else: chat, version and hash, of a workspace or of the agent session saved with it. */
const SNAPSHOT_KEY = /^chats\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(\d{1,10})-[0-9a-f]{64}(\.session)?\.tgz$/;
/** Every key a record names. */
const RECORDED = '(select object_key from workspace_snapshots union all select object_key from agent_session_snapshots) recorded';
const SNAPSHOT_PREFIX = 'chats/';
const ACTIVE = `('running', 'awaiting_answer')`;

export type SnapshotReason = 'admin' | 'idle' | 'manual';

export interface SnapshotInfo {
  version: number;
  bytes: number;
  entries: number;
  createdAt: string;
}

export interface SandboxInventoryItem {
  /** A chat's sandbox, or one waiting in the warm pool. */
  kind: 'chat' | 'warm';
  /** Null: a stopped chat that only has a saved workspace. */
  sandboxId: string | null;
  chatId: string | null;
  chatTitle: string | null;
  ownerId: string | null;
  ownerEmail: string | null;
  /** The provider the sandbox can reach. */
  providerId: string | null;
  /** What the chat is set to now: the agent that works in the sandbox, and its model. */
  agentId: string | null;
  modelId: string | null;
  /** The chat's turns so far, and what they cost: reported tokens at the price table, an estimate. */
  turns: number;
  usageCostMicroUsd: number;
  lifecycle: 'running' | 'saving' | 'stopped' | 'warm';
  /** What the sandbox server reports; null when the sandbox is gone or was not asked. */
  runtimeState: string | null;
  createdAt: string | null;
  lastUsedAt: string | null;
  expiresAt: string | null;
  activeTurnId: string | null;
  limits: { cpu: string; memory: string };
  usage: { cpuPercent: number; memoryUsedMiB: number; memoryTotalMiB: number } | null;
  snapshot: (SnapshotInfo & { reason: string }) | null;
  /** Name of the last failed save, stop or restore. Never a message. */
  error: string | null;
}

/** The turn that would continue a saved agent session. */
export interface SessionUse {
  agentId: AgentId;
  modelId: string;
  providerId: string;
  turnId: string;
}

export interface LifecycleStatus {
  state: 'none' | 'running' | 'saving' | 'stopped';
  savedAt: string | null;
  error: string | null;
}

/** How many sandboxes the list asks the sandbox server about at a time. */
const INSPECT_BATCH = 8;

/** Maps a few at a time, in order: neither one after another nor all at once. */
async function inBatches<T, R>(rows: ReadonlyArray<T>, map: (row: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < rows.length; start += INSPECT_BATCH) {
    results.push(...(await Promise.all(rows.slice(start, start + INSPECT_BATCH).map(map))));
  }
  return results;
}

const isGone = (error: unknown): boolean => error instanceof SandboxApiException && error.statusCode === 404;

/** A stored object as a log line may name it: by chat and version, and by nothing else. */
const describeKey = (key: string): string => {
  const match = SNAPSHOT_KEY.exec(key);
  return match === null ? 'a stored object' : `saved ${match[3] === undefined ? 'workspace' : 'agent session'} ${match[2] ?? ''} of chat ${match[1] ?? ''}`;
};
/** The name of a failure, never its message: a message can quote a request. */
const failureName = (error: unknown): string => (error instanceof SnapshotStoreError ? error.message : error instanceof Error ? error.name : 'unknown error');

/**
 * What happens to a chat's sandbox when nobody is using it, and how its files come back.
 *
 * A sandbox that has been idle for the configured time is stopped: its workspace is packed
 * inside the sandbox, stored in object storage, read back and compared with its hash, and only
 * then is the sandbox removed. A failure at any step leaves the sandbox where it was. The next
 * turn of that chat gets a new sandbox with the saved files in it.
 *
 * While a workspace is being saved the chat is marked `saving`, and turn admission refuses a
 * turn for a chat in that state; the mark and the admission both take the chat's row lock, so
 * one of them always sees the other. Saved workspaces hold `/workspace` only, and no credential
 * is ever in a sandbox. The agent's own conversation is saved as a second object, recorded with
 * the workspace copy it belongs to and removed with it. It is a convenience on top: when it could
 * not be saved, or may not or cannot be continued, a new session is told what was said.
 *
 * Stored copies are removed in three ways, all of them here. A copy whose record is deleted (an
 * older version, a discarded workspace, a deleted chat) is queued by a database trigger and
 * removed by the sweep, which runs whenever object storage is configured, with or without idle
 * stops. A copy that was stored but never recorded, because the process died between the two,
 * is found by a search of the store that runs after a start and then about once an hour.
 *
 * This assumes a single API process, like the turn lifecycle, and that the bucket's `chats/`
 * keys belong to this deployment's database alone: the search removes what that database has no
 * record of.
 */
@Injectable()
export class SandboxLifecycle implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(SandboxLifecycle.name);
  private timer: NodeJS.Timeout | undefined;
  private sweeping: Promise<void> | undefined;
  private stopping = false;
  private readonly touched = new Map<string, number>();
  /** Queued removals that failed, and when each may be tried again. Lost on a restart, which only means an earlier retry. */
  private readonly deferred = new Map<string, number>();
  /** Keys being stored right now: written, or about to be, and not recorded yet. */
  private readonly saving = new Set<string>();
  private reconcileAt = 0;
  private reconcileAfter: string | undefined;
  /** Tests shorten these. */
  removalRetryMs = REMOVAL_RETRY_MS;
  orphanAgeMs = ORPHAN_AGE_MS;

  constructor(
    @Inject(OpenSandboxService) private readonly sandboxes: OpenSandboxService,
    @Inject(SnapshotStore) private readonly store: SnapshotStore,
    @Inject(Database) private readonly database: Database,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** False when no object storage is configured: nothing can be saved, so nothing is stopped for idleness. */
  get snapshotsAvailable(): boolean {
    return this.store.configured;
  }

  async onApplicationBootstrap(): Promise<void> {
    // A save that was cut short by a restart changed nothing: the sandbox is still there.
    await this.database.query(`update chats set sandbox_state = case when sandbox_id is null then 'none' else 'running' end where sandbox_state = 'saving'`);
    // Also with idle stops turned off: the sweep is what removes stored copies nothing refers to.
    if (!this.store.configured) return;
    this.timer = setInterval(() => void this.sweep(), SWEEP_MS);
    this.timer.unref();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopping = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    await this.sweeping?.catch(() => undefined);
  }

  /** Notes that the chat's sandbox is in use, so it is not stopped for idleness. Cheap enough to call on every request. */
  touch(chatId: string): void {
    const now = Date.now();
    if (now - (this.touched.get(chatId) ?? 0) < TOUCH_EVERY_MS) return;
    this.touched.set(chatId, now);
    if (this.touched.size > 10_000) this.touched.clear();
    void this.database.query('update chats set sandbox_used_at = now() where id = $1 and sandbox_id is not null', [chatId]).catch(() => undefined);
  }

  /**
   * One pass: removes stored objects nothing refers to any more, then stops sandboxes that have
   * been idle too long. Each part fails on its own, so a store that does not answer delays only
   * what needs it.
   */
  sweep(): Promise<void> {
    this.sweeping ??= this.sweepOnce()
      .catch((error: unknown) => {
        this.logger.warn(`The idle sweep failed: ${error instanceof Error ? error.name : 'unknown error'}`);
      })
      .finally(() => {
        this.sweeping = undefined;
      });
    return this.sweeping;
  }

  private async sweepOnce(): Promise<void> {
    if (!this.store.configured || this.stopping) return;
    await this.drainRemovals().catch((error: unknown) => {
      this.logger.warn(`Queued removals of saved workspaces could not be read: ${failureName(error)}`);
    });
    if (Date.now() >= this.reconcileAt) {
      this.reconcileAt = Date.now() + RECONCILE_MS;
      await this.reconcile().catch((error: unknown) => {
        this.logger.warn(`The search for unrecorded saved workspaces failed: ${failureName(error)}`);
      });
      // More keys than one search looks at: the next sweep goes on from where this one stopped.
      if (this.reconcileAfter !== undefined) this.reconcileAt = 0;
    }
    const idleSeconds = this.config.sandbox.idleStopSeconds;
    // Shutdown can begin during the parts above.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (idleSeconds === 0 || this.stopping) return;
    const idle = await this.database.query<{ id: string }>(
      `select id from chats
       where sandbox_id is not null and sandbox_state = 'running'
         and coalesce(sandbox_used_at, updated_at) < now() - make_interval(secs => $1)
         and not exists (select 1 from turns where turns.chat_id = chats.id and turns.status in ${ACTIVE})
       order by coalesce(sandbox_used_at, updated_at) limit $2`,
      [idleSeconds, STOPS_PER_SWEEP],
    );
    for (const { id } of idle.rows) {
      // Shutdown can begin between two stops.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (this.stopping) return;
      // A failure is recorded on the chat and tried again on a later pass; the sandbox stays.
      await this.stop(id, 'idle').catch(() => undefined);
    }
  }

  /**
   * Removes the stored objects that are queued for removal. Every key is handled on its own: one
   * that cannot be removed stays queued, is named in the log by chat and version, and is left
   * out of the following passes for a while, so it cannot keep the keys queued after it waiting.
   */
  private async drainRemovals(): Promise<void> {
    const now = Date.now();
    for (const [key, retryAt] of this.deferred) if (retryAt <= now) this.deferred.delete(key);
    const removals = await this.database.query<{ key: string }>(
      'select object_key as key from snapshot_removals where not (object_key = any($1::text[])) order by created_at limit $2',
      [[...this.deferred.keys()], REMOVALS_PER_SWEEP],
    );
    let failures = 0;
    for (const { key } of removals.rows) {
      if (this.stopping || failures >= FAILURES_PER_PASS) return;
      try {
        // A discarded workspace starts again at version 1, so a save can have recorded this very key since it was queued.
        const recorded = await this.database.query(`select 1 from ${RECORDED} where object_key = $1`, [key]);
        // No await between this check and the request: a save marks its key before it stores anything.
        if (this.saving.has(key)) continue;
        if ((recorded.rowCount ?? 0) === 0) await this.store.delete(key);
        await this.database.query('delete from snapshot_removals where object_key = $1', [key]);
      } catch (error) {
        failures += 1;
        this.deferred.set(key, Date.now() + this.removalRetryMs);
        this.logger.warn(`The ${describeKey(key)} could not be removed from object storage (${failureName(error)}). It stays queued.`);
      }
    }
  }

  /**
   * Removes stored objects that no record knows of: what a save leaves behind when the process
   * dies after storing and before recording. Only keys of the form a save makes are considered,
   * only when they are older than `minAgeMs` by the store's own clock, and only when neither a
   * record nor a save in progress has them. Anything else under the prefix is left alone.
   * Returns how many were removed.
   */
  async reconcile(minAgeMs: number = this.orphanAgeMs): Promise<number> {
    if (!this.store.configured) return 0;
    const { objects, truncated } = await this.store.list(SNAPSHOT_PREFIX, {
      limit: RECONCILE_KEYS,
      ...(this.reconcileAfter === undefined ? {} : { after: this.reconcileAfter }),
    });
    this.reconcileAfter = truncated ? objects.at(-1)?.key : undefined;
    const cutoff = Date.now() - minAgeMs;
    const old = objects.flatMap(({ key, lastModified }) => (SNAPSHOT_KEY.test(key) && lastModified !== undefined && lastModified.getTime() <= cutoff ? [key] : []));
    if (old.length === 0) return 0;
    const recorded = await this.database.query<{ key: string }>(`select object_key as key from ${RECORDED} where object_key = any($1::text[])`, [old]);
    const known = new Set(recorded.rows.map((row) => row.key));
    let removed = 0;
    let failures = 0;
    for (const key of old) {
      if (this.stopping || failures >= FAILURES_PER_PASS) break;
      if (known.has(key)) continue;
      try {
        // Asked again for this key alone: a save that failed and was repeated writes the same key.
        const again = await this.database.query(`select 1 from ${RECORDED} where object_key = $1`, [key]);
        if ((again.rowCount ?? 0) > 0 || this.saving.has(key)) continue;
        await this.store.delete(key);
        removed += 1;
        this.logger.warn(`Removed the ${describeKey(key)} from object storage: it was stored and never recorded.`);
      } catch (error) {
        failures += 1;
        this.logger.warn(`The unrecorded ${describeKey(key)} could not be removed from object storage (${failureName(error)}).`);
      }
    }
    return removed;
  }

  /** Saves the chat's workspace and keeps the sandbox running. */
  save(chatId: string, reason: SnapshotReason): Promise<SnapshotInfo> {
    return this.saveThen(chatId, reason, false);
  }

  /** Saves the chat's workspace, checks the stored copy, and only then removes the sandbox. */
  stop(chatId: string, reason: SnapshotReason): Promise<SnapshotInfo> {
    return this.saveThen(chatId, reason, true);
  }

  private async saveThen(chatId: string, reason: SnapshotReason, remove: boolean): Promise<SnapshotInfo> {
    if (!UUID.test(chatId)) throw new ApiError(404, 'chat_not_found', 'Chat not found.');
    if (!this.store.configured) throw new ApiError(503, 'snapshots_unavailable', 'No object storage is configured, so a workspace cannot be saved.');
    const { sandboxId, ownerId } = await this.claim(chatId);
    let problem: string | undefined;
    try {
      const sandbox = await this.sandboxes.attach(sandboxId);
      let saved: SnapshotInfo;
      try {
        const { archive, summary } = await exportWorkspace(sandbox, this.config.sandbox.archive);
        saved = await this.storeWorkspace(chatId, ownerId, archive, summary, reason);
        // The workspace is safe by now, and stays saved whatever happens to the session.
        await this.saveSession(chatId, saved.version, sandbox).catch((error: unknown) => {
          this.logger.warn(`The agent session of chat ${chatId} could not be saved (${error instanceof WorkspaceArchiveError ? error.problem : failureName(error)}). Its next one gets the transcript.`);
        });
      } finally {
        await sandbox.close().catch(() => undefined);
      }
      if (remove) {
        // Only now: a copy that could be read back and matched its hash exists.
        await this.sandboxes.destroy(sandboxId);
        await this.database.query(
          `update chats set sandbox_id = null, agent_session = null, session_agent_id = null, session_model_id = null,
             sandbox_provider_id = null, sandbox_state = 'stopped', sandbox_error = null
           where id = $1 and sandbox_id = $2`,
          [chatId, sandboxId],
        );
      }
      return saved;
    } catch (error) {
      if (isGone(error)) {
        // The sandbox expired on its own. What was saved before, if anything, is what the chat has.
        await this.forget(chatId, sandboxId);
        throw new ApiError(404, 'sandbox_not_found', 'This chat has no sandbox any more.');
      }
      problem = error instanceof WorkspaceArchiveError ? error.problem : 'snapshot_failed';
      this.logger.warn(`The workspace of chat ${chatId} could not be saved: ${problem}`);
      throw new ApiError(502, 'snapshot_failed', `The workspace could not be saved (${problem}). The sandbox was kept.`);
    } finally {
      await this.database
        .query(`update chats set sandbox_state = 'running', sandbox_error = $2 where id = $1 and sandbox_state = 'saving'`, [chatId, problem ?? null])
        .catch(() => undefined);
    }
  }

  /** Marks the chat as being saved, unless a turn is running in it. Serialised with turn admission by the chat's row lock. */
  private async claim(chatId: string): Promise<{ sandboxId: string; ownerId: string | null }> {
    return this.database.transaction(async (client) => {
      const chat = await client.query<{ sandboxId: string | null; state: string; ownerId: string | null }>(
        'select sandbox_id as "sandboxId", sandbox_state as state, owner_id as "ownerId" from chats where id = $1 for update',
        [chatId],
      );
      const row = chat.rows[0];
      if (row === undefined) throw new ApiError(404, 'chat_not_found', 'Chat not found.');
      if (row.sandboxId === null) throw new ApiError(404, 'sandbox_not_found', 'This chat has no sandbox.');
      if (row.state === 'saving') throw new ApiError(409, 'workspace_busy', "This chat's workspace is already being saved.");
      // A separate statement, so it sees a turn that was admitted while this one waited for the lock.
      const running = await client.query(`select 1 from turns where chat_id = $1 and status in ${ACTIVE}`, [chatId]);
      if ((running.rowCount ?? 0) > 0) throw new ApiError(409, 'turn_in_progress', 'This chat is running a turn. Stop it first.');
      await client.query(`update chats set sandbox_state = 'saving' where id = $1`, [chatId]);
      return { sandboxId: row.sandboxId, ownerId: row.ownerId };
    });
  }

  /** Stores an archive, reads it back, and has it recorded only if what came back is what was sent. */
  private async storeVerified<T>(key: string, archive: Uint8Array, sha256: string, record: () => Promise<T>): Promise<T> {
    // From before the object exists until it is recorded, the removal passes leave this key alone.
    this.saving.add(key);
    try {
      await this.store.put(key, archive);
      const stored = await this.store.get(key);
      if (stored === undefined || createHash('sha256').update(stored).digest('hex') !== sha256) {
        await this.store.delete(key).catch(() => undefined);
        throw new WorkspaceArchiveError('integrity_mismatch');
      }
      // If the process dies here, the object is in no table: `reconcile` finds it later.
      return await record();
    } finally {
      this.saving.delete(key);
    }
  }

  private async storeWorkspace(
    chatId: string,
    ownerId: string | null,
    archive: Uint8Array,
    summary: { sha256: string; entries: number },
    reason: SnapshotReason,
  ): Promise<SnapshotInfo> {
    const latest = await this.database.query<{ version: number }>('select coalesce(max(version), 0) as version from workspace_snapshots where chat_id = $1', [chatId]);
    const version = (latest.rows[0]?.version ?? 0) + 1;
    const key = `${SNAPSHOT_PREFIX}${chatId}/${version}-${summary.sha256}.tgz`;
    const inserted = await this.storeVerified(key, archive, summary.sha256, () =>
      this.database.query<{ createdAt: Date }>(
        `insert into workspace_snapshots (chat_id, owner_id, version, object_key, sha256, bytes, entries, format, image, reason)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning created_at as "createdAt"`,
        [chatId, ownerId, version, key, summary.sha256, archive.byteLength, summary.entries, ARCHIVE_FORMAT, this.config.sandbox.image, reason],
      ),
    );
    // Older copies go only now that a newer one is recorded; the trigger queues their objects for removal.
    await this.database.query('delete from workspace_snapshots where chat_id = $1 and version <= $2', [chatId, version - SNAPSHOTS_KEPT]);
    return { version, bytes: archive.byteLength, entries: summary.entries, createdAt: (inserted.rows[0]?.createdAt ?? new Date()).toISOString() };
  }

  /** Saves the agent's own conversation with the workspace copy just made, when the chat has one that may be kept. */
  private async saveSession(chatId: string, version: number, sandbox: OpenSandboxSession): Promise<void> {
    const { rows } = await this.database.query<{ agentId: string | null; modelId: string | null; providerId: string | null; state: unknown; hidden: boolean }>(
      `select session_agent_id as "agentId", session_model_id as "modelId", sandbox_provider_id as "providerId", agent_session as state,
              exists (select 1 from messages where chat_id = chats.id and parts::text like '%"freeform": "(hidden)"%') as hidden
       from chats where id = $1`,
      [chatId],
    );
    const row = rows[0];
    if (row?.agentId == null || row.modelId === null || row.providerId === null || !Object.hasOwn(AGENTS, row.agentId)) return;
    // The user typed something into a field the agent marked secret. The conversation has it in
    // the clear, and it was promised to the agent only: it is not put into storage.
    if (row.hidden) return;
    const agentId = row.agentId as AgentId;
    const nativeId = nativeSessionId(agentId, row.state);
    if (nativeId === undefined) return;
    const { archive, summary } = await exportAgentSession(sandbox, agentId, nativeId);
    const key = `${SNAPSHOT_PREFIX}${chatId}/${version}-${summary.sha256}.session.tgz`;
    await this.storeVerified(key, archive, summary.sha256, () =>
      this.database.query(
        `insert into agent_session_snapshots (snapshot_id, agent_id, model_id, provider_id, native_id, object_key, sha256, bytes, format)
         select id, $3, $4, $5, $6, $7, $8, $9, $10 from workspace_snapshots where chat_id = $1 and version = $2`,
        [chatId, version, agentId, row.modelId, row.providerId, nativeId, key, summary.sha256, archive.byteLength, SESSION_FORMAT],
      ),
    );
  }

  /**
   * The agent session saved with a workspace copy, for a turn of the same agent, model and
   * provider. Undefined when there is none, when it cannot be read or does not match its hash, or
   * when another turn ran after it was saved: that session does not know what was said since.
   */
  private async savedSession(snapshotId: string, turn: SessionUse): Promise<SavedAgentSession | undefined> {
    const { rows } = await this.database.query<{ nativeId: string; key: string; sha256: string }>(
      `select sessions.native_id as "nativeId", sessions.object_key as key, sessions.sha256
       from agent_session_snapshots sessions join workspace_snapshots saved on saved.id = sessions.snapshot_id
       where sessions.snapshot_id = $1 and sessions.agent_id = $2 and sessions.model_id = $3 and sessions.provider_id = $4 and sessions.format = $5
         and not exists (select 1 from turns where chat_id = saved.chat_id and id <> $6 and started_at > saved.created_at)`,
      [snapshotId, turn.agentId, turn.modelId, turn.providerId, SESSION_FORMAT, turn.turnId],
    );
    const row = rows[0];
    if (row === undefined) return undefined;
    const archive = await this.store.get(row.key);
    if (archive === undefined || inspectSessionArchive(archive, turn.agentId, row.nativeId).sha256 !== row.sha256) throw new WorkspaceArchiveError('integrity_mismatch');
    return { agentId: turn.agentId, nativeId: row.nativeId, archive, sha256: row.sha256 };
  }

  /**
   * Removes the chat's sandbox without saving: the administrator's "delete sandbox".
   *
   * Deleted: the sandbox itself, with whatever is in its workspace that was not saved, and the
   * chat's agent session. Not deleted: the chat, its messages, and every workspace saved
   * earlier, both the records and the stored objects. The chat's next turn starts from the
   * newest of those. Saved workspaces go only when their owner discards them (`discardSaved`),
   * when the chat is deleted, or when newer versions replace them.
   */
  async remove(chatId: string): Promise<void> {
    if (!UUID.test(chatId)) throw new ApiError(404, 'chat_not_found', 'Chat not found.');
    const { sandboxId } = await this.claim(chatId);
    try {
      await this.sandboxes.destroy(sandboxId);
      await this.forget(chatId, sandboxId);
    } finally {
      await this.database.query(`update chats set sandbox_state = 'running' where id = $1 and sandbox_state = 'saving'`, [chatId]).catch(() => undefined);
    }
  }

  /** The chat's sandbox is gone: it is left with its saved workspace, or with nothing. */
  private async forget(chatId: string, sandboxId: string): Promise<void> {
    await this.database.query(
      `update chats set sandbox_id = null, agent_session = null, session_agent_id = null, session_model_id = null, sandbox_provider_id = null,
         sandbox_state = case when exists (select 1 from workspace_snapshots where chat_id = $1) then 'stopped' else 'none' end
       where id = $1 and sandbox_id = $2`,
      [chatId, sandboxId],
    );
  }

  /**
   * The newest saved workspace of a chat that can still be read and still matches its hash, or
   * undefined when the chat has none. Throws when copies are recorded but none can be used: a
   * chat that had files must not quietly continue with an empty workspace. The agent session
   * saved with that same copy comes along when `use` may continue it.
   */
  async latest(chatId: string, use?: SessionUse): Promise<{ archive: Uint8Array; sha256: string; version: number; session: SavedAgentSession | undefined } | undefined> {
    const { rows } = await this.database.query<{ id: string; version: number; key: string; sha256: string; format: string }>(
      'select id, version, object_key as key, sha256, format from workspace_snapshots where chat_id = $1 order by version desc',
      [chatId],
    );
    if (rows.length === 0) return undefined;
    let problem: ArchiveProblem = 'integrity_mismatch';
    for (const row of rows) {
      if (row.format !== ARCHIVE_FORMAT) continue;
      const archive = await this.store.get(row.key).catch(() => undefined);
      if (archive === undefined) continue;
      try {
        if (inspectArchive(archive, this.config.sandbox.archive).sha256 === row.sha256) {
          const session =
            use === undefined
              ? undefined
              : await this.savedSession(row.id, use).catch(() => {
                  this.logger.warn(`Saved agent session ${row.version} of chat ${chatId} cannot be used.`);
                  return undefined;
                });
          return { archive, sha256: row.sha256, version: row.version, session };
        }
      } catch (error) {
        if (error instanceof WorkspaceArchiveError) problem = error.problem;
      }
      this.logger.warn(`Saved workspace ${row.version} of chat ${chatId} cannot be used.`);
    }
    await this.database.query('update chats set sandbox_error = $2 where id = $1', [chatId, 'restore_failed']).catch(() => undefined);
    throw new WorkspaceArchiveError(problem);
  }

  /** Forgets every saved workspace of a chat, so that its next turn starts with an empty one. The owner's explicit choice. */
  async discardSaved(chatId: string): Promise<void> {
    await this.database.query('delete from workspace_snapshots where chat_id = $1', [chatId]);
    await this.database.query(`update chats set sandbox_state = 'none', sandbox_error = null where id = $1 and sandbox_id is null`, [chatId]);
  }

  async status(chatId: string): Promise<LifecycleStatus> {
    const { rows } = await this.database.query<{ state: LifecycleStatus['state']; error: string | null; savedAt: Date | null }>(
      `select sandbox_state as state, sandbox_error as error,
              (select max(created_at) from workspace_snapshots where chat_id = chats.id) as "savedAt"
       from chats where id = $1`,
      [chatId],
    );
    const row = rows[0];
    return { state: row?.state ?? 'none', error: row?.error ?? null, savedAt: row?.savedAt?.toISOString() ?? null };
  }

  /** Every sandbox this deployment knows of, and every stopped chat with a saved workspace. Control center only. */
  async inventory(): Promise<SandboxInventoryItem[]> {
    const limits = this.config.sandbox.resource;
    const chats = await this.database.query<{
      chatId: string;
      title: string;
      ownerId: string | null;
      ownerEmail: string | null;
      sandboxId: string | null;
      providerId: string | null;
      state: 'running' | 'saving' | 'stopped';
      usedAt: Date | null;
      error: string | null;
      turnId: string | null;
      snapshot: (SnapshotInfo & { reason: string }) | null;
      agentId: string;
      modelId: string;
      turns: number;
      usageCostMicroUsd: number;
    }>(
      `select chats.id as "chatId", chats.title, chats.agent_id as "agentId", chats.model_id as "modelId",
              (select count(*)::int from turns where chat_id = chats.id) as turns,
              (select coalesce(sum(usage_cost_microusd), 0)::float8 from turns where chat_id = chats.id) as "usageCostMicroUsd", chats.owner_id as "ownerId", users.email as "ownerEmail",
              chats.sandbox_id as "sandboxId", chats.sandbox_provider_id as "providerId", chats.sandbox_state as state,
              chats.sandbox_used_at as "usedAt", chats.sandbox_error as error,
              (select id from turns where chat_id = chats.id and status in ${ACTIVE} limit 1) as "turnId",
              (select json_build_object('version', version, 'bytes', bytes, 'entries', entries, 'createdAt', created_at, 'reason', reason)
                 from workspace_snapshots where chat_id = chats.id order by version desc limit 1) as snapshot
       from chats left join users on users.id = chats.owner_id
       where chats.sandbox_id is not null or chats.sandbox_state = 'stopped'
       order by coalesce(chats.sandbox_used_at, chats.updated_at) desc limit 200`,
    );
    const warm = await this.database.query<{ sandboxId: string; createdAt: Date }>(
      'select sandbox_id as "sandboxId", created_at as "createdAt" from warm_sandboxes order by created_at limit 50',
    );
    const live = async (sandboxId: string | null) => {
      if (sandboxId === null) return { info: undefined, usage: undefined };
      const [info, usage] = await Promise.all([this.sandboxes.inspect(sandboxId).catch(() => undefined), this.sandboxes.usage(sandboxId)]);
      return { info, usage };
    };
    const ofChats = await inBatches(chats.rows, async (chat): Promise<SandboxInventoryItem> => {
      const { info, usage } = await live(chat.sandboxId);
      return {
        kind: 'chat',
        sandboxId: chat.sandboxId,
        chatId: chat.chatId,
        chatTitle: chat.title,
        ownerId: chat.ownerId,
        ownerEmail: chat.ownerEmail,
        providerId: chat.providerId,
        agentId: chat.agentId,
        modelId: chat.modelId,
        turns: chat.turns,
        usageCostMicroUsd: chat.usageCostMicroUsd,
        lifecycle: chat.sandboxId === null ? 'stopped' : chat.state,
        runtimeState: info?.state ?? null,
        createdAt: info?.createdAt.toISOString() ?? null,
        lastUsedAt: chat.usedAt?.toISOString() ?? null,
        expiresAt: info?.expiresAt?.toISOString() ?? null,
        activeTurnId: chat.turnId,
        limits,
        usage: usage ?? null,
        snapshot: chat.snapshot,
        error: chat.error,
      };
    });
    const waiting = await inBatches(warm.rows, async (sandbox): Promise<SandboxInventoryItem> => {
      const { info, usage } = await live(sandbox.sandboxId);
      return {
        kind: 'warm',
        sandboxId: sandbox.sandboxId,
        chatId: null,
        chatTitle: null,
        ownerId: null,
        ownerEmail: null,
        providerId: null,
        agentId: null,
        modelId: null,
        turns: 0,
        usageCostMicroUsd: 0,
        lifecycle: 'warm',
        runtimeState: info?.state ?? null,
        createdAt: sandbox.createdAt.toISOString(),
        lastUsedAt: null,
        expiresAt: info?.expiresAt?.toISOString() ?? null,
        activeTurnId: null,
        limits,
        usage: usage ?? null,
        snapshot: null,
        error: null,
      };
    });
    return [...ofChats, ...waiting];
  }
}
