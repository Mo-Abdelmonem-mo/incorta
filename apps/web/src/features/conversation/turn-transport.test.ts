import { Chat } from '@ai-sdk/react';
import type { UIMessage, UIMessageChunk } from 'ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/api/client';
import { buildUserMessage, withoutTurnReply } from './messages';
import { QUESTIONS_TOOL } from './questions';
import { createTurnTransport } from './turn-transport';

/**
 * These tests run the real AI SDK `Chat` (what `useChat` wraps) over the real transport. Only
 * `fetch` is replaced, with responses in the shape the API sends. No model is involved.
 */

const CHAT = 'c0ffee00-0000-4000-8000-000000000001';

function sse(chunks: ReadonlyArray<UIMessageChunk>, turnId = 'turn-1'): Response {
  const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream', 'x-turn-id': turnId } });
}

const reply = (messageId: string, text: string): UIMessageChunk[] => [
  { type: 'start', messageId },
  { type: 'text-start', id: 't1' },
  { type: 'text-delta', id: 't1', delta: text },
  { type: 'text-end', id: 't1' },
  { type: 'finish' },
];

interface Call {
  url: string;
  method: string;
  body: unknown;
}

function stubFetch(respond: (call: Call) => Response): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
    };
    calls.push(call);
    return Promise.resolve(respond(call));
  });
  return calls;
}

function createChat(messages: UIMessage[] = []): { chat: Chat<UIMessage>; turnIds: string[]; errors: Error[] } {
  const turnIds: string[] = [];
  const errors: Error[] = [];
  const chat = new Chat<UIMessage>({
    id: CHAT,
    messages,
    transport: createTurnTransport(CHAT, (id) => turnIds.push(id)),
    onError: (error) => errors.push(error),
  });
  return { chat, turnIds, errors };
}

const textOf = (message: UIMessage | undefined): string =>
  (message?.parts ?? []).map((part) => (part.type === 'text' ? part.text : '')).join('');

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sending a message', () => {
  it('posts only the new message to the turns route and reports the turn id', async () => {
    const calls = stubFetch(() => sse(reply('a1', 'Hello'), 'turn-42'));
    const { chat, turnIds } = createChat([{ id: 'old', role: 'user', parts: [{ type: 'text', text: 'earlier' }] }]);

    const attachment = { id: 'f1', name: 'a.png', mediaType: 'image/png', size: 3 };
    await chat.sendMessage(buildUserMessage(CHAT, 'm1', 'Build it', [attachment]), { body: { attachmentIds: ['f1'] } });

    expect(calls).toEqual([
      { url: `/api/chats/${CHAT}/turns`, method: 'POST', body: { message: { id: 'm1', text: 'Build it', attachmentIds: ['f1'] } } },
    ]);
    expect(turnIds).toEqual(['turn-42']);
    expect(chat.status).toBe('ready');
    expect(chat.messages.map((message) => [message.id, message.role])).toEqual([['old', 'user'], ['m1', 'user'], ['a1', 'assistant']]);
    expect(textOf(chat.messages.at(-1))).toBe('Hello');
  });

  it('turns a refused request into an ApiError that carries the server code', async () => {
    stubFetch(() => Response.json({ code: 'provider_not_configured', message: 'Anthropic is not configured.' }, { status: 409 }));
    const { chat, errors } = createChat();

    await chat.sendMessage(buildUserMessage(CHAT, 'm1', 'Hi', []));

    expect(chat.status).toBe('error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(ApiError);
    expect((errors[0] as ApiError).code).toBe('provider_not_configured');
  });

  it('signs in and retries once when the session is missing', async () => {
    let signedIn = false;
    const calls = stubFetch((call) => {
      if (call.url === '/api/session') {
        signedIn = true;
        return Response.json({ userId: 'u', role: 'user' });
      }
      return signedIn ? sse(reply('a1', 'ok')) : Response.json({ code: 'not_signed_in', message: 'A session is required.' }, { status: 401 });
    });
    const { chat } = createChat();

    await chat.sendMessage(buildUserMessage(CHAT, 'm1', 'Hi', []));

    expect(calls.map((call) => call.url)).toEqual([`/api/chats/${CHAT}/turns`, '/api/session', `/api/chats/${CHAT}/turns`]);
    expect(textOf(chat.messages.at(-1))).toBe('ok');
  });
});

describe('rejoining a running turn', () => {
  const user: UIMessage = { id: 'm1', role: 'user', parts: [{ type: 'text', text: 'Build it' }] };
  const savedPartial: UIMessage = { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'Hello wor' }] };

  it('shows the replayed reply once after a refresh in the middle of a turn', async () => {
    const calls = stubFetch(() => sse(reply('a1', 'Hello world'), 'turn-7'));
    const { chat, turnIds } = createChat(withoutTurnReply([user, savedPartial], { assistantMessageId: 'a1' }));

    await chat.resumeStream();

    expect(calls).toEqual([{ url: `/api/chats/${CHAT}/stream`, method: 'GET', body: undefined }]);
    expect(turnIds).toEqual(['turn-7']);
    expect(chat.messages.map((message) => message.id)).toEqual(['m1', 'a1']);
    expect(textOf(chat.messages.at(-1))).toBe('Hello world');
  });

  it('replaces, rather than appends to, a partial reply that was left in place', async () => {
    stubFetch(() => sse(reply('a1', 'Hello world')));
    const { chat } = createChat([user, savedPartial]);

    await chat.resumeStream();

    expect(chat.messages.map((message) => message.id)).toEqual(['m1', 'a1']);
    expect(textOf(chat.messages.at(-1))).toBe('Hello world');
  });

  it('does nothing when the server says no turn is running (204)', async () => {
    stubFetch(() => new Response(null, { status: 204 }));
    const { chat, errors } = createChat([user, savedPartial]);

    await chat.resumeStream();

    expect(chat.status).toBe('ready');
    expect(errors).toEqual([]);
    expect(chat.messages).toEqual([user, savedPartial]);
  });
});

describe('a question from the agent', () => {
  it('arrives as a tool part and is completed by the same stream, without a second request', async () => {
    const question = { allowPartialAnswers: false, questions: [{ id: 'q1', question: 'Which colour?' }] };
    const output = { action: 'answered', answers: { q1: { optionIds: [], freeform: 'blue' } } };
    const calls = stubFetch(() =>
      sse([
        { type: 'start', messageId: 'a1' },
        { type: 'tool-input-available', toolCallId: 'call-1', toolName: QUESTIONS_TOOL, input: question, dynamic: true },
        { type: 'tool-output-available', toolCallId: 'call-1', output, dynamic: true },
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', delta: 'Blue it is.' },
        { type: 'text-end', id: 't1' },
        { type: 'finish' },
      ]),
    );
    const { chat } = createChat();

    await chat.sendMessage(buildUserMessage(CHAT, 'm1', 'Pick a colour', []));

    // One request only: an answered question must never resubmit the conversation.
    expect(calls).toHaveLength(1);
    const parts = chat.messages.at(-1)?.parts ?? [];
    expect(parts[0]).toMatchObject({ type: 'dynamic-tool', toolName: QUESTIONS_TOOL, toolCallId: 'call-1', state: 'output-available', input: question, output });
    expect(textOf(chat.messages.at(-1))).toBe('Blue it is.');
  });
});
