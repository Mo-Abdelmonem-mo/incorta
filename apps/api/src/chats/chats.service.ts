import { Inject, Injectable } from '@nestjs/common';
import type { UIMessage } from 'ai';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../common/api-error.js';
import { Database } from '../database/database.js';
import type { AgentSelection } from '../agents/catalog.js';
import { PROFILE_IDS, type Settings, SettingsService } from '../settings/settings.service.js';
import { routeAllows } from '../turns/routing.js';

export interface Chat {
  id: string;
  title: string;
  agentId: string;
  providerId: string;
  modelId: string;
  /** A playground chat is an administrator's trial run and is not listed with ordinary chats. */
  kind: 'chat' | 'playground';
  /** The profile the chat was started from, if any. Its effort and output limit apply to the chat's turns. */
  profileId: string | null;
  createdAt: string;
  updatedAt: string;
}

const CHAT_COLUMNS = `id, title, agent_id as "agentId", provider_id as "providerId",
  model_id as "modelId", kind, profile_id as "profileId", created_at as "createdAt", updated_at as "updatedAt"`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const notFound = (): ApiError => new ApiError(404, 'chat_not_found', 'Chat not found.');

/**
 * Chats and their messages. Every statement is scoped to the owner, so a chat that belongs
 * to someone else is indistinguishable from one that does not exist.
 */
@Injectable()
export class ChatsService {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(SettingsService) private readonly settings: SettingsService,
  ) {}

  /**
   * Creates a chat for a combination that is offered right now. `playground` is for the
   * control center only: it marks the chat as a trial run and may pin a prompt version to it.
   */
  async create(
    principal: Principal,
    input: { title: string; agentId: string; modelId: string; profileId?: string | null | undefined },
    playground?: { promptVersion: number | null },
  ): Promise<Chat> {
    const settings = await this.settings.read();
    const selection = this.offeredFor(settings, playground === undefined ? 'chat' : 'playground', input.agentId, input.modelId);
    const profileId = PROFILE_IDS.find((id) => id === input.profileId) ?? null;
    // A profile is a name for one pair: it cannot be attached to another.
    if (profileId !== null && (settings.profiles[profileId].agentId !== selection.agent.id || settings.profiles[profileId].modelId !== selection.model.id)) {
      throw new ApiError(422, 'profile_mismatch', 'That profile is for another agent or model.');
    }
    const { rows } = await this.database.query<Chat>(
      `insert into chats (owner_id, title, agent_id, provider_id, model_id, kind, prompt_version, profile_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning ${CHAT_COLUMNS}`,
      [
        principal.userId,
        input.title,
        selection.agent.id,
        selection.provider.id,
        selection.model.id,
        playground === undefined ? 'chat' : 'playground',
        playground?.promptVersion ?? null,
        profileId,
      ],
    );
    return this.one(rows);
  }

  async list(principal: Principal): Promise<Chat[]> {
    const { rows } = await this.database.query<Chat>(
      `select ${CHAT_COLUMNS} from chats where owner_id = $1 and kind = 'chat' order by updated_at desc, id`,
      [principal.userId],
    );
    return rows;
  }

  async get(principal: Principal, chatId: string): Promise<Chat> {
    if (!UUID.test(chatId)) throw notFound();
    const { rows } = await this.database.query<Chat>(
      `select ${CHAT_COLUMNS} from chats where id = $1 and owner_id = $2`,
      [chatId, principal.userId],
    );
    return this.one(rows);
  }

  async rename(principal: Principal, chatId: string, title: string): Promise<Chat> {
    if (!UUID.test(chatId)) throw notFound();
    const { rows } = await this.database.query<Chat>(
      `update chats set title = $3, updated_at = now() where id = $1 and owner_id = $2
       returning ${CHAT_COLUMNS}`,
      [chatId, principal.userId, title],
    );
    return this.one(rows);
  }

  /**
   * Changes the agent and model the chat's next turn runs with. Only the selection is written:
   * the sandbox and the agent's session are left as they are, and the turn lifecycle compares
   * them with the selection when the next turn starts and moves the workspace itself.
   */
  async switchSelection(principal: Principal, chatId: string, input: { agentId: string; modelId: string }): Promise<Chat> {
    if (!UUID.test(chatId)) throw notFound();
    return this.database.transaction(async (client) => {
      // A turn's admission locks this row too, so no turn can start between the check and the update.
      const { rows } = await client.query<Chat>(`select ${CHAT_COLUMNS} from chats where id = $1 and owner_id = $2 for update`, [
        chatId,
        principal.userId,
      ]);
      const chat = this.one(rows);
      if (chat.agentId === input.agentId && chat.modelId === input.modelId) return chat;
      const active = await client.query(`select 1 from turns where chat_id = $1 and status in ('running', 'awaiting_answer') limit 1`, [chatId]);
      if (active.rows.length > 0) {
        throw new ApiError(409, 'turn_in_progress', 'The agent and model cannot be changed while this chat is running a turn.');
      }
      const selection = this.offeredFor(await this.settings.read(client), chat.kind, input.agentId, input.modelId);
      // A profile is a name for one pair, so it does not follow the chat to another.
      const updated = await client.query<Chat>(
        `update chats set agent_id = $2, provider_id = $3, model_id = $4, profile_id = null, updated_at = now()
         where id = $1 returning ${CHAT_COLUMNS}`,
        [chatId, selection.agent.id, selection.provider.id, selection.model.id],
      );
      return this.one(updated.rows);
    });
  }

  /** Deletes the chat and its messages. Returns the sandbox the caller must now destroy, if any. */
  async delete(principal: Principal, chatId: string): Promise<{ sandboxId: string | null }> {
    if (!UUID.test(chatId)) throw notFound();
    const { rows } = await this.database.query<{ sandboxId: string | null }>(
      'delete from chats where id = $1 and owner_id = $2 returning sandbox_id as "sandboxId"',
      [chatId, principal.userId],
    );
    return this.one(rows);
  }

  async messages(principal: Principal, chatId: string): Promise<UIMessage[]> {
    await this.get(principal, chatId);
    const { rows } = await this.database.query<UIMessage>(
      'select id, role, parts, metadata from messages where chat_id = $1 order by position',
      [chatId],
    );
    return rows.map(({ metadata, ...message }) => (metadata == null ? message : { ...message, metadata }));
  }

  /** The selection, if it is offered right now for this kind of chat. One rule for creating a chat and for changing one. */
  private offeredFor(settings: Settings, kind: Chat['kind'], agentId: string, modelId: string): AgentSelection {
    const selection = this.settings.offered(settings, agentId, modelId);
    // What the operation's route does not allow is not offered, whatever the catalog says.
    if (selection === undefined || !routeAllows(settings.routing.routes[kind], selection)) {
      throw new ApiError(422, 'unsupported_selection', 'This agent cannot run this model.');
    }
    return selection;
  }

  private one<Row>(rows: Row[]): Row {
    const [row] = rows;
    if (row === undefined) throw notFound();
    return row;
  }
}
