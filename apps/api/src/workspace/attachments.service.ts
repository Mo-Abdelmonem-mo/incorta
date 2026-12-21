import { Inject, Injectable } from '@nestjs/common';
import type { Principal } from '../auth/principal.js';
import { ChatsService } from '../chats/chats.service.js';
import { ApiError } from '../common/api-error.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { Database } from '../database/database.js';
import { rasterImageType } from './workspace.service.js';

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
/** Uploads that were never sent with a message. Beyond this the oldest must be sent or expire. */
const MAX_PENDING_PER_CHAT = 8;
const PENDING_HOURS = 24;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9.+-]{0,60}\/[a-z0-9][a-z0-9.+-]{0,60}$/;

export interface Attachment {
  id: string;
  name: string;
  mediaType: string;
  size: number;
}

/**
 * Reduces a client file name to something safe to use as a file name inside a sandbox and in
 * a response header: no directories, no control characters, nothing a shell would interpret.
 */
export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).at(-1) ?? '';
  const cleaned = base
    .normalize('NFKC')
    .replace(/[^A-Za-z0-9._ -]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s-]+/, '')
    .trim()
    .slice(0, 100);
  return cleaned.length === 0 ? 'file' : cleaned;
}

/** Files a user attaches to a message, kept until the message is sent and then with the chat. */
@Injectable()
export class AttachmentsService {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(ChatsService) private readonly chats: ChatsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async store(
    principal: Principal,
    chatId: string,
    upload: { name: string; mediaType: string; data: Uint8Array },
  ): Promise<Attachment> {
    await this.chats.get(principal, chatId);
    if (upload.data.length === 0) throw new ApiError(400, 'empty_attachment', 'The file is empty.');
    if (upload.data.length > MAX_ATTACHMENT_BYTES) {
      throw new ApiError(413, 'attachment_too_large', 'Files up to 5 MB can be attached.');
    }
    const declared = upload.mediaType.split(';')[0]?.trim().toLowerCase() ?? '';
    if (!MEDIA_TYPE.test(declared)) {
      throw new ApiError(415, 'unsupported_media_type', 'That file type cannot be attached.');
    }
    // An image is whatever its bytes say it is. Anything that only claims to be one is stored as plain data.
    const mediaType = rasterImageType(upload.data) ?? (declared.startsWith('image/') ? 'application/octet-stream' : declared);

    return this.database.transaction(async (client) => {
      // One upload of an account at a time: the totals below are then of everything it holds,
      // which a row lock cannot promise while there is no row yet.
      await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`attachments:${principal.userId}`]);
      // Unsent files that ran out, of every chat and every account, not only of this chat.
      await client.query(
        `delete from attachments where message_id is null and created_at < now() - make_interval(hours => $1)`,
        [PENDING_HOURS],
      );
      const held = await client.query<{ bytes: string }>('select coalesce(sum(size), 0)::bigint as bytes from attachments where owner_id = $1', [
        principal.userId,
      ]);
      if (Number(held.rows[0]?.bytes ?? 0) + upload.data.length > this.config.userLimits.attachmentBytes) {
        throw new ApiError(429, 'attachment_storage_full', 'This account has no room left for attachments. Delete chats or files to make room.');
      }
      const pending = await client.query('select 1 from attachments where chat_id = $1 and message_id is null for update', [chatId]);
      if ((pending.rowCount ?? 0) >= MAX_PENDING_PER_CHAT) {
        throw new ApiError(429, 'too_many_attachments', 'Send or remove the files already attached first.');
      }
      const { rows } = await client.query<Attachment>(
        `insert into attachments (chat_id, owner_id, name, media_type, size, data)
         values ($1, $2, $3, $4, $5, $6) returning id, name, media_type as "mediaType", size`,
        [chatId, principal.userId, safeFileName(upload.name), mediaType, upload.data.length, Buffer.from(upload.data)],
      );
      const [row] = rows;
      if (row === undefined) throw new Error('The attachment was not stored.');
      return row;
    });
  }

  async read(principal: Principal, chatId: string, attachmentId: string): Promise<Attachment & { data: Buffer }> {
    await this.chats.get(principal, chatId);
    const { rows } = await this.database.query<Attachment & { data: Buffer }>(
      `select id, name, media_type as "mediaType", size, data from attachments
       where id = $1 and chat_id = $2 and owner_id = $3`,
      [attachmentId, chatId, principal.userId],
    );
    const [row] = rows;
    if (row === undefined) throw new ApiError(404, 'attachment_not_found', 'Attachment not found.');
    return row;
  }

  /** Removes an attachment that has not been sent yet. */
  async discard(principal: Principal, chatId: string, attachmentId: string): Promise<void> {
    await this.chats.get(principal, chatId);
    await this.database.query(
      'delete from attachments where id = $1 and chat_id = $2 and owner_id = $3 and message_id is null',
      [attachmentId, chatId, principal.userId],
    );
  }
}
