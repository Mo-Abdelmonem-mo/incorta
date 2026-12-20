import { describe, expect, it } from 'vitest';
import type { Attachment } from '@/api/types';
import { acceptFiles, discardUpload, type Draft, uploadDraft } from './draft';

const file = (name: string, size: number): File => new File([new Uint8Array(size)], name, { type: 'text/plain' });

describe('acceptFiles', () => {
  it('accepts files within the limits', () => {
    expect(acceptFiles(0, [file('a.txt', 10)])).toMatchObject({ problem: null, accepted: [{ name: 'a.txt' }] });
  });

  it('refuses empty and oversized files and says why', () => {
    const result = acceptFiles(0, [file('empty.txt', 0), file('big.bin', 5 * 1024 * 1024 + 1), file('ok.txt', 1)]);
    expect(result.accepted.map((accepted) => accepted.name)).toEqual(['ok.txt']);
    expect(result.problem).toContain('5 MB');
  });

  it('keeps a message to four files', () => {
    const result = acceptFiles(3, [file('a', 1), file('b', 1)]);
    expect(result.accepted.map((accepted) => accepted.name)).toEqual(['a']);
    expect(result.problem).toContain('4');
  });
});

describe('discardUpload', () => {
  const uploaded = { chatId: 'chat-1', attachment: { id: 'id-a', name: 'a', mediaType: 'text/plain', size: 1 } };

  it('deletes the server copy of an uploaded attachment', () => {
    const calls: string[][] = [];
    discardUpload({ key: 'k', file: file('a', 1), uploaded }, (chatId, id) => {
      calls.push([chatId, id]);
      return Promise.resolve();
    });
    expect(calls).toEqual([['chat-1', 'id-a']]);
  });

  it('calls nothing for a file that was never uploaded', () => {
    let called = false;
    discardUpload({ key: 'k', file: file('a', 1) }, () => {
      called = true;
      return Promise.resolve();
    });
    expect(called).toBe(false);
  });

  it('ignores a failed delete', async () => {
    const rejections: unknown[] = [];
    const record = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', record);
    discardUpload({ key: 'k', file: file('a', 1), uploaded }, () => Promise.reject(new Error('offline')));
    await new Promise((resolve) => setTimeout(resolve, 0));
    process.off('unhandledRejection', record);
    expect(rejections).toEqual([]);
  });
});

describe('uploadDraft', () => {
  const saved = (name: string): Attachment => ({ id: `id-${name}`, name, mediaType: 'text/plain', size: 1 });

  it('uploads each file once and does not upload again on a retry', async () => {
    const uploads: string[] = [];
    const upload = (_: string, item: File): Promise<Attachment> => {
      uploads.push(item.name);
      return Promise.resolve(saved(item.name));
    };
    const draft: Draft = { text: 'hi', attachments: [{ key: 'k1', file: file('a', 1) }, { key: 'k2', file: file('b', 1) }] };

    const first = await uploadDraft('chat-1', draft, upload);
    expect(first.error).toBeUndefined();
    expect(first.attachments.map((attachment) => attachment.id)).toEqual(['id-a', 'id-b']);

    const second = await uploadDraft('chat-1', first.draft, upload);
    expect(second.attachments.map((attachment) => attachment.id)).toEqual(['id-a', 'id-b']);
    expect(uploads).toEqual(['a', 'b']);
  });

  it('reports the failure, sends nothing, and remembers the uploads that worked', async () => {
    const upload = (_: string, item: File): Promise<Attachment> =>
      item.name === 'bad' ? Promise.reject(new Error('refused')) : Promise.resolve(saved(item.name));
    const draft: Draft = { text: 'hi', attachments: [{ key: 'k1', file: file('good', 1) }, { key: 'k2', file: file('bad', 1) }] };

    const result = await uploadDraft('chat-1', draft, upload);

    expect(result.error).toBeInstanceOf(Error);
    expect(result.attachments).toEqual([]);
    expect(result.draft.attachments.map((item) => item.uploaded?.attachment.id)).toEqual(['id-good', undefined]);
  });

  it('uploads again for a different chat', async () => {
    const uploads: string[] = [];
    const upload = (chatId: string, item: File): Promise<Attachment> => {
      uploads.push(chatId);
      return Promise.resolve(saved(item.name));
    };
    const first = await uploadDraft('chat-1', { text: '', attachments: [{ key: 'k', file: file('a', 1) }] }, upload);
    await uploadDraft('chat-2', first.draft, upload);
    expect(uploads).toEqual(['chat-1', 'chat-2']);
  });
});
