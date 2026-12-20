import type { FileUIPart, UIMessage } from 'ai';
import { attachmentUrl } from '@/api/workspace';
import type { ActiveTurn, Attachment } from '@/api/types';

/**
 * The messages to show before rejoining a running turn.
 *
 * The server saves the reply of a running turn every few seconds, and its stream replays the
 * turn from the first event. The saved partial reply is therefore dropped, so the replay is
 * the only copy on screen and no text appears twice after a refresh.
 */
export function withoutTurnReply(messages: ReadonlyArray<UIMessage>, activeTurn: Pick<ActiveTurn, 'assistantMessageId'> | null): UIMessage[] {
  if (activeTurn === null) return [...messages];
  return messages.filter((message) => message.id !== activeTurn.assistantMessageId);
}

/** The user message as the server will save it, so the optimistic copy matches a later reload. */
export function buildUserMessage(chatId: string, id: string, text: string, attachments: ReadonlyArray<Attachment>): UIMessage {
  const files: FileUIPart[] = attachments.map((attachment) => ({
    type: 'file',
    mediaType: attachment.mediaType,
    filename: attachment.name,
    url: attachmentUrl(chatId, attachment.id),
  }));
  return { id, role: 'user', parts: [{ type: 'text', text }, ...files] };
}

export interface TurnRequest {
  message: { id: string; text: string; attachmentIds?: string[] };
}

function readAttachmentIds(body: unknown): string[] {
  if (typeof body !== 'object' || body === null || !('attachmentIds' in body)) return [];
  const ids = body.attachmentIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
}

/**
 * The body of `POST /chats/:id/turns`: only the new user message. The server owns the
 * history, and the message id is the idempotency key of the request.
 */
export function toTurnRequest(messages: ReadonlyArray<UIMessage>, body: unknown): TurnRequest {
  const message = messages.at(-1);
  if (message?.role !== 'user') throw new Error('A turn starts with a user message.');
  const text = message.parts.map((part) => (part.type === 'text' ? part.text : '')).join('');
  const attachmentIds = readAttachmentIds(body);
  return { message: { id: message.id, text, ...(attachmentIds.length === 0 ? {} : { attachmentIds }) } };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
