import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { SandboxApiException } from '@alibaba-group/opensandbox';
import { ApiError } from '../common/api-error.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { Database } from '../database/database.js';
import { OpenSandboxService } from './opensandbox.service.js';
import { SnapshotStore } from './snapshot-store.js';
import { ARCHIVE_FORMAT, type ArchiveProblem, exportWorkspace, inspectArchive, WorkspaceArchiveError } from './workspace-archive.js';

const SWEEP_MS = 60_000;
/** Chats stopped per sweep, so one sweep cannot hold the API for long. */
const STOPS_PER_SWEEP = 3;
/** Saved workspaces kept per chat: the newest, and the one before it in case the newest cannot be read. */
const SNAPSHOTS_KEPT = 2;
const TOUCH_EVERY_MS = 30_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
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

export interface LifecycleStatus {
  state: 'none' | 'running' | 'saving' | 'stopped';
  savedAt: string | null;
  error: string | null;
}

const isGone = (error: unknown): boolean => error instanceof SandboxApiException && error.statusCode === 404;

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
 * one of them always sees the other. Saved workspaces hold `/workspace` only: no credential is
 * ever in a sandbox, and the agent's own session is not saved (a new session is started).
 *
 * This assumes a single API process, like the turn lifecycle.
 */
@Injectable()
export class SandboxLifecycle implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(SandboxLifecycle.name);
  private timer: NodeJS.Timeout | undefined;
  private sweeping: Promise<void> | undefined;
  private stopping = false;
  private readonly touched = new Map<string, number>();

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
    if (!this.store.configured || this.config.sandbox.idleStopSeconds === 0) return;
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

  /** One pass: removes stored objects nothing refers to any more, then stops sandboxes that have been idle too long. */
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
    const removals = await this.database.query<{ key: string }>('select object_key as key from snapshot_removals order by created_at limit 50');
    for (const { key } of removals.rows) {
      await this.store.delete(key);
      await this.database.query('delete from snapshot_removals where object_key = $1', [key]);
    }
    const idleSeconds = this.config.sandbox.idleStopSeconds;
    if (idleSeconds === 0) return;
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
        saved = await this.storeVerified(chatId, ownerId, archive, summary, reason);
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

  /** Stores an archive, reads it back, and records it only if what came back is what was sent. */
  private async storeVerified(
    chatId: string,
    ownerId: string | null,
    archive: Uint8Array,
    summary: { sha256: string; entries: number },
    reason: SnapshotReason,
  ): Promise<SnapshotInfo> {
    const latest = await this.database.query<{ version: number }>('select coalesce(max(version), 0) as version from workspace_snapshots where chat_id = $1', [chatId]);
    const version = (latest.rows[0]?.version ?? 0) + 1;
    const key = `chats/${chatId}/${version}-${summary.sha256}.tgz`;
    await this.store.put(key, archive);
    const stored = await this.store.get(key);
    if (stored === undefined || createHash('sha256').update(stored).digest('hex') !== summary.sha256) {
      await this.store.delete(key).catch(() => undefined);
      throw new WorkspaceArchiveError('integrity_mismatch');
    }
    const inserted = await this.database.query<{ createdAt: Date }>(
      `insert into workspace_snapshots (chat_id, owner_id, version, object_key, sha256, bytes, entries, format, image, reason)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning created_at as "createdAt"`,
      [chatId, ownerId, version, key, summary.sha256, archive.byteLength, summary.entries, ARCHIVE_FORMAT, this.config.sandbox.image, reason],
    );
    // Older copies go only now that a newer one is recorded; the trigger queues their objects for removal.
    await this.database.query('delete from workspace_snapshots where chat_id = $1 and version <= $2', [chatId, version - SNAPSHOTS_KEPT]);
    return { version, bytes: archive.byteLength, entries: summary.entries, createdAt: (inserted.rows[0]?.createdAt ?? new Date()).toISOString() };
  }

  /** Removes the chat's sandbox without saving. A workspace saved earlier is kept. */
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
   * chat that had files must not quietly continue with an empty workspace.
   */
  async latest(chatId: string): Promise<{ archive: Uint8Array; sha256: string; version: number } | undefined> {
    const { rows } = await this.database.query<{ version: number; key: string; sha256: string; format: string }>(
      'select version, object_key as key, sha256, format from workspace_snapshots where chat_id = $1 order by version desc',
      [chatId],
    );
    if (rows.length === 0) return undefined;
    let problem: ArchiveProblem = 'integrity_mismatch';
    for (const row of rows) {
      if (row.format !== ARCHIVE_FORMAT) continue;
      const archive = await this.store.get(row.key).catch(() => undefined);
      if (archive === undefined) continue;
      try {
        if (inspectArchive(archive, this.config.sandbox.archive).sha256 === row.sha256) return { archive, sha256: row.sha256, version: row.version };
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
    }>(
      `select chats.id as "chatId", chats.title, chats.owner_id as "ownerId", users.email as "ownerEmail",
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
    const items: SandboxInventoryItem[] = [];
    for (const chat of chats.rows) {
      const { info, usage } = await live(chat.sandboxId);
      items.push({
        kind: 'chat',
        sandboxId: chat.sandboxId,
        chatId: chat.chatId,
        chatTitle: chat.title,
        ownerId: chat.ownerId,
        ownerEmail: chat.ownerEmail,
        providerId: chat.providerId,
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
      });
    }
    for (const sandbox of warm.rows) {
      const { info, usage } = await live(sandbox.sandboxId);
      items.push({
        kind: 'warm',
        sandboxId: sandbox.sandboxId,
        chatId: null,
        chatTitle: null,
        ownerId: null,
        ownerEmail: null,
        providerId: null,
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
      });
    }
    return items;
  }
}
