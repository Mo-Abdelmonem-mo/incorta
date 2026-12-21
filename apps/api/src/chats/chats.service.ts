import { Inject, Injectable } from '@nestjs/common';
import type { UIMessage } from 'ai';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../common/api-error.js';
import { Database } from '../database/database.js';
import { PROFILE_IDS, SettingsService } from '../settings/settings.service.js';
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
    const selection = this.settings.offered(settings, input.agentId, input.modelId);
    // What the operation's route does not allow is not offered, whatever the catalog says.
    if (selection === undefined || !routeAllows(settings.routing.routes[playground === undefined ? 'chat' : 'playground'], selection)) {
      throw new ApiError(422, 'unsupported_selection', 'This agent cannot run this model.');
    }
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

  private one<Row>(rows: Row[]): Row {
    const [row] = rows;
    if (row === undefined) throw notFound();
    return row;
  }
}
