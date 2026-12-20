import type { UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { buildUserMessage, formatBytes, toTurnRequest, withoutTurnReply } from './messages';

const user: UIMessage = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Build it' }] };
const partial: UIMessage = { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'Work in prog' }] };

describe('withoutTurnReply', () => {
  it('drops the saved partial reply of the running turn, so its replay is the only copy', () => {
    expect(withoutTurnReply([user, partial], { assistantMessageId: 'a1' })).toEqual([user]);
  });

  it('keeps every message when no turn is running', () => {
    expect(withoutTurnReply([user, partial], null)).toEqual([user, partial]);
  });

  it('keeps earlier replies of the same chat', () => {
    const earlier: UIMessage = { id: 'a0', role: 'assistant', parts: [{ type: 'text', text: 'Done.' }] };
    expect(withoutTurnReply([earlier, user, partial], { assistantMessageId: 'a1' })).toEqual([earlier, user]);
  });
});

describe('buildUserMessage', () => {
  it('matches what the server saves: text, then one file part per attachment', () => {
    const message = buildUserMessage('chat-1', 'm1', 'Look at this', [{ id: 'f1', name: 'shot.png', mediaType: 'image/png', size: 10 }]);
    expect(message).toEqual({
      id: 'm1',
      role: 'user',
      parts: [
        { type: 'text', text: 'Look at this' },
        { type: 'file', mediaType: 'image/png', filename: 'shot.png', url: '/api/chats/chat-1/attachments/f1' },
      ],
    });
  });
});

describe('toTurnRequest', () => {
  it('sends only the new user message, with its id as the idempotency key', () => {
    expect(toTurnRequest([partial, user], undefined)).toEqual({ message: { id: 'u1', text: 'Build it' } });
  });

  it('carries attachment ids and never the file contents or the history', () => {
    const message = buildUserMessage('chat-1', 'm1', 'Hi', [{ id: 'f1', name: 'a.txt', mediaType: 'text/plain', size: 1 }]);
    expect(toTurnRequest([user, partial, message], { attachmentIds: ['f1'] })).toEqual({
      message: { id: 'm1', text: 'Hi', attachmentIds: ['f1'] },
    });
  });

  it('refuses to start a turn from anything but a user message', () => {
    expect(() => toTurnRequest([user, partial], undefined)).toThrow();
    expect(() => toTurnRequest([], undefined)).toThrow();
  });
});

describe('formatBytes', () => {
  it('uses the largest fitting unit', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
  });
});
