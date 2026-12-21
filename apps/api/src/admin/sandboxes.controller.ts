import { Controller, Delete, Get, HttpCode, Inject, Param, Post, UseGuards } from '@nestjs/common';
import { AdminGuard, CurrentPrincipal, type Principal, PrincipalGuard } from '../auth/principal.js';
import { ApiError } from '../common/api-error.js';
import { Database } from '../database/database.js';
import { type SandboxInventoryItem, SandboxLifecycle, type SnapshotInfo } from '../sandbox/sandbox-lifecycle.js';
import { recordAudit } from './audit.js';

/**
 * A sandbox as the control center lists it. The chat's title is left out on purpose: a title
 * is made from the first message, and the control center shows records, never what was written.
 */
export type AdminSandbox = Omit<SandboxInventoryItem, 'chatTitle'>;

export interface SandboxesView {
  /** False when no object storage is configured: saving and stopping are refused. */
  snapshotsAvailable: boolean;
  sandboxes: AdminSandbox[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function withoutTitle(item: SandboxInventoryItem): AdminSandbox {
  const sandbox: Partial<SandboxInventoryItem> = { ...item };
  delete sandbox.chatTitle;
  return sandbox as AdminSandbox;
}

/** The stable code of a refusal, for the audit record. Never its message. */
function outcomeOf(error: unknown): string {
  if (!(error instanceof ApiError)) return 'failed';
  const body = error.getResponse();
  const code = typeof body === 'object' ? (body as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : 'failed';
}

/**
 * Sandboxes in the control center: what exists, and saving, stopping or deleting one. Both
 * guards run on every route. Every action is audited whether it worked or was refused, with
 * ids and an outcome only: nothing from a workspace is read here or recorded.
 */
@Controller('admin/sandboxes')
@UseGuards(PrincipalGuard, AdminGuard)
export class SandboxesController {
  constructor(
    @Inject(SandboxLifecycle) private readonly lifecycle: SandboxLifecycle,
    @Inject(Database) private readonly database: Database,
  ) {}

  @Get()
  async list(): Promise<SandboxesView> {
    const items = await this.lifecycle.inventory();
    return {
      snapshotsAvailable: this.lifecycle.snapshotsAvailable,
      sandboxes: items.map(withoutTitle),
    };
  }

  /** Saves the chat's workspace and leaves its sandbox running. */
  @Post(':chatId/snapshot')
  @HttpCode(200)
  snapshot(@CurrentPrincipal() actor: Principal, @Param('chatId') chatId: string): Promise<SnapshotInfo> {
    return this.audited(actor, 'sandbox_snapshot', chatId, () => this.lifecycle.save(chatId, 'admin'));
  }

  /** Saves the workspace, and removes the sandbox only once the saved copy was checked. */
  @Post(':chatId/stop')
  @HttpCode(200)
  stop(@CurrentPrincipal() actor: Principal, @Param('chatId') chatId: string): Promise<SnapshotInfo> {
    return this.audited(actor, 'sandbox_stop', chatId, () => this.lifecycle.stop(chatId, 'admin'));
  }

  /** Removes the sandbox without saving. A workspace saved earlier is kept. */
  @Delete(':chatId')
  @HttpCode(204)
  async remove(@CurrentPrincipal() actor: Principal, @Param('chatId') chatId: string): Promise<void> {
    await this.audited(actor, 'sandbox_delete', chatId, () => this.lifecycle.remove(chatId).then(() => undefined));
  }

  private async audited<Result extends SnapshotInfo | undefined>(
    actor: Principal,
    action: string,
    chatId: string,
    work: () => Promise<Result>,
  ): Promise<Result> {
    // Checked here as well, so that nothing but an id can become an audit target.
    if (!UUID.test(chatId)) throw new ApiError(404, 'chat_not_found', 'Chat not found.');
    // Read before the action: afterwards a stopped or deleted sandbox is no longer on the chat.
    const before = await this.database.query<{ sandboxId: string | null }>('select sandbox_id as "sandboxId" from chats where id = $1', [chatId]);
    const sandboxId = before.rows[0]?.sandboxId ?? null;
    try {
      const result = await work();
      await recordAudit(this.database, {
        actorId: actor.userId,
        action,
        target: chatId,
        detail: { sandboxId, outcome: 'ok', ...(result === undefined ? {} : { version: result.version, bytes: result.bytes, entries: result.entries }) },
      });
      return result;
    } catch (error) {
      await recordAudit(this.database, { actorId: actor.userId, action, target: chatId, detail: { sandboxId, outcome: outcomeOf(error) } }).catch(() => undefined);
      throw error;
    }
  }
}
