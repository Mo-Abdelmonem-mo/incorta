import { deleteAttachment, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_MESSAGE, uploadAttachment } from '@/api/workspace';
import type { Attachment } from '@/api/types';

/** A file chosen in the composer. It is uploaded when the message is sent. */
export interface DraftAttachment {
  key: string;
  file: File;
  /** Set once uploaded, so a retried send does not upload the same file again. */
  uploaded?: { chatId: string; attachment: Attachment };
}

/** What the user has typed and attached but not yet sent. */
export interface Draft {
  text: string;
  attachments: DraftAttachment[];
}

export const EMPTY_DRAFT: Draft = { text: '', attachments: [] };

/** Checks files against the limits the server enforces, so most mistakes are caught before sending. */
export function acceptFiles(current: number, files: ReadonlyArray<File>): { accepted: File[]; problem: string | null } {
  const room = Math.max(0, MAX_ATTACHMENTS_PER_MESSAGE - current);
  const sized = files.filter((file) => file.size > 0 && file.size <= MAX_ATTACHMENT_BYTES);
  const accepted = sized.slice(0, room);
  let problem: string | null = null;
  if (sized.length < files.length) problem = 'Files must be between 1 byte and 5 MB.';
  else if (accepted.length < sized.length) problem = `A message can carry up to ${MAX_ATTACHMENTS_PER_MESSAGE} files.`;
  return { accepted, problem };
}

/**
 * Tells the server to drop the stored copy of an attachment the user removed from the draft.
 * Best effort: nothing waits on it and a failure is ignored, because the server also expires
 * unsent uploads on its own.
 */
export function discardUpload(
  attachment: DraftAttachment,
  discard: (chatId: string, attachmentId: string) => Promise<void> = deleteAttachment,
): void {
  if (attachment.uploaded === undefined) return;
  discard(attachment.uploaded.chatId, attachment.uploaded.attachment.id).catch(() => undefined);
}

/**
 * Uploads whatever is not yet uploaded to this chat. Always returns the draft with the
 * uploads that succeeded recorded; `error` is the first failure, if any.
 */
export async function uploadDraft(
  chatId: string,
  draft: Draft,
  upload: (chatId: string, file: File) => Promise<Attachment> = uploadAttachment,
): Promise<{ draft: Draft; attachments: Attachment[]; error: unknown }> {
  const results = await Promise.allSettled(
    draft.attachments.map(async (item): Promise<DraftAttachment> => {
      if (item.uploaded?.chatId === chatId) return item;
      return { ...item, uploaded: { chatId, attachment: await upload(chatId, item.file) } };
    }),
  );
  const failure = results.find((result) => result.status === 'rejected');
  const attachments = results
    .map((result, index) => (result.status === 'fulfilled' ? result.value : draft.attachments[index]))
    .filter((item) => item !== undefined);
  return {
    draft: { text: draft.text, attachments },
    attachments: failure === undefined ? attachments.flatMap((item) => (item.uploaded === undefined ? [] : [item.uploaded.attachment])) : [],
    error: failure?.reason,
  };
}
