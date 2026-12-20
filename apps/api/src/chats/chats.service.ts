import { Inject, Injectable } from '@nestjs/common';
import type { UIMessage } from 'ai';
import { resolveSelection } from '../agents/catalog.js';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../common/api-error.js';
import { Database } from '../database/database.js';

export interface Chat {
  id: string;
  title: string;
  agentId: string;
  providerId: string;
  modelId: string;
  createdAt: string;
  updatedAt: string;
}

const CHAT_COLUMNS = `id, title, agent_id as "agentId", provider_id as "providerId",
  model_id as "modelId", created_at as "createdAt", updated_at as "updatedAt"`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const notFound = (): ApiError => new ApiError(404, 'chat_not_found', 'Chat not found.');

/**
 * Chats and their messages. Every statement is scoped to the owner, so a chat that belongs
 * to someone else is indistinguishable from one that does not exist.
 */
@Injectable()
export class ChatsService {
  constructor(@Inject(Database) private readonly database: Database) {}

  async create(principal: Principal, input: { title: string; agentId: string; modelId: string }): Promise<Chat> {
    const selection = resolveSelection(input.agentId, input.modelId);
    if (selection === undefined) {
      throw new ApiError(422, 'unsupported_selection', 'This agent cannot run this model.');
    }
    const { rows } = await this.database.query<Chat>(
      `insert into chats (owner_id, title, agent_id, provider_id, model_id)
       values ($1, $2, $3, $4, $5) returning ${CHAT_COLUMNS}`,
      [principal.userId, input.title, selection.agent.id, selection.provider.id, selection.model.id],
    );
    return this.one(rows);
  }

  async list(principal: Principal): Promise<Chat[]> {
    const { rows } = await this.database.query<Chat>(
      `select ${CHAT_COLUMNS} from chats where owner_id = $1 order by updated_at desc, id`,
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
