import { api, apiFetch, toApiError } from './client';
import type { Attachment, PreviewSession, SandboxView, WorkspaceFile, WorkspaceListing } from './types';

const chatPath = (chatId: string): string => `/chats/${encodeURIComponent(chatId)}`;

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 4;

export const getSandbox = (chatId: string, signal?: AbortSignal): Promise<SandboxView> =>
  api(`${chatPath(chatId)}/sandbox`, { signal });

/** Gives up the saved files of a stopped chat, so its next message starts with an empty workspace. */
export const discardSavedWorkspace = (chatId: string): Promise<SandboxView> => api(`${chatPath(chatId)}/sandbox/saved`, { method: 'DELETE' });

/** Asks for the chat's preview address. Asking again while it is in use keeps the same address. */
export const openPreviewSession = (chatId: string, signal?: AbortSignal): Promise<PreviewSession> =>
  api(`${chatPath(chatId)}/preview-session`, { method: 'POST', signal });

/** One directory level of the chat's workspace. `path` is relative; '' is the root. */
export const listFiles = (chatId: string, path: string, signal?: AbortSignal): Promise<WorkspaceListing> =>
  api(`${chatPath(chatId)}/files?path=${encodeURIComponent(path)}`, { signal });

export const readFile = (chatId: string, path: string, signal?: AbortSignal): Promise<WorkspaceFile> =>
  api(`${chatPath(chatId)}/files/content?path=${encodeURIComponent(path)}`, { signal });

export const attachmentUrl = (chatId: string, attachmentId: string): string =>
  `/api${chatPath(chatId)}/attachments/${encodeURIComponent(attachmentId)}`;

/** Removes an uploaded file that no message carries yet. The server ignores one that was sent. */
export const deleteAttachment = (chatId: string, attachmentId: string): Promise<void> =>
  api(`${chatPath(chatId)}/attachments/${encodeURIComponent(attachmentId)}`, { method: 'DELETE' });

/** Uploads one file as the raw request body. The server decides whether its type is allowed. */
export async function uploadAttachment(chatId: string, file: File): Promise<Attachment> {
  const response = await apiFetch(`/api${chatPath(chatId)}/attachments`, {
    method: 'POST',
    headers: {
      'content-type': file.type === '' ? 'application/octet-stream' : file.type,
      'x-file-name': encodeURIComponent(file.name),
    },
    body: file,
  });
  if (!response.ok) throw await toApiError(response);
  return (await response.json()) as Attachment;
}
