import { DefaultChatTransport, type UIMessage } from 'ai';
import { streamUrl, turnsUrl } from '@/api/chats';
import { apiFetch, toApiError } from '@/api/client';
import { toTurnRequest } from './messages';

const TURN_ID_HEADER = 'x-turn-id';

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

/**
 * The transport between `useChat` and the server-owned turn.
 *
 * - Send posts only the new user message to `POST /chats/:id/turns`.
 * - Reconnect reads `GET /chats/:id/stream`, which replays the running turn from its start
 *   (`resumeStreamIsReplay` stays at its default, true) and answers 204 when nothing runs.
 * - A rejected request becomes an `ApiError`, so the UI can act on its code.
 * - The turn id of every stream is reported: stopping and answering need it.
 */
export function createTurnTransport(chatId: string, onTurnId: (turnId: string) => void): DefaultChatTransport<UIMessage> {
  return new DefaultChatTransport<UIMessage>({
    api: turnsUrl(chatId),
    fetch: async (input, init) => {
      const response = await apiFetch(urlOf(input), init);
      if (!response.ok) throw await toApiError(response);
      const turnId = response.headers.get(TURN_ID_HEADER);
      if (turnId !== null) onTurnId(turnId);
      return response;
    },
    prepareSendMessagesRequest: ({ messages, body }) => ({ body: toTurnRequest(messages, body) }),
    prepareReconnectToStreamRequest: () => ({ api: streamUrl(chatId) }),
  });
}
