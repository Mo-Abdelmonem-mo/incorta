import { useChat } from '@ai-sdk/react';
import type { ChatStatus, UIMessage } from 'ai';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { answerTurn, openChat, stopTurn } from '@/api/chats';
import { ApiError } from '@/api/client';
import { describeError } from '@/api/errors';
import type { OpenChat } from '@/api/types';
import { type Draft, uploadDraft } from './draft';
import { buildUserMessage, withoutTurnReply } from './messages';
import { createTurnTransport } from './turn-transport';

/** How many times in a row a running turn is rejoined before the user is asked to do it. */
const MAX_AUTOMATIC_REJOINS = 4;
/** What the AI SDK puts in a stream error when it hides the cause. It tells the user nothing. */
const SDK_GENERIC_ERROR = 'An error occurred.';

export interface TurnNotice {
  message: string;
  /** Offered when the turn may still be running on the server and can be rejoined. */
  canReconnect: boolean;
}

export interface Turn {
  messages: UIMessage[];
  status: ChatStatus;
  /** A turn is running or being started. */
  isBusy: boolean;
  isUploading: boolean;
  isStopping: boolean;
  notice: TurnNotice | null;
  /** The last turn started but did not complete. A message the server refused is not a turn. */
  didFail: boolean;
  /** Questions answered in this session whose result has not arrived on the stream yet. */
  submittedAnswers: ReadonlySet<string>;
  send: (draft: Draft) => Promise<void>;
  stop: () => Promise<void>;
  answer: (toolCallId: string, output: unknown) => Promise<void>;
  reconnect: () => void;
  dismissNotice: () => void;
}

interface TurnOptions {
  /** The turn ended, in any way. Used to refresh what depends on it. */
  onSettled: () => void;
  /** The server refused the message and saved nothing: it goes back into the composer. */
  onRejected: (draft: Draft) => void;
}

/**
 * Connects `useChat` to a turn that belongs to the server.
 *
 * `useChat` renders the stream; everything else is decided by the server and read back with
 * `sync`: after a turn ends, after a stop, after an error, and when the chat is opened while a
 * turn is running. `sync` loads the saved messages and rejoins the running turn, if any.
 */
export function useTurn(chatId: string, opened: OpenChat, { onSettled, onRejected }: TurnOptions): Turn {
  const turnId = useRef<string | null>(opened.activeTurn?.id ?? null);
  const alive = useRef(true);
  const syncs = useRef(0);
  const rejoins = useRef(0);
  /** The message on its way, until the server is known to have saved it. */
  const sending = useRef<{ id: string; draft: Draft } | null>(null);
  const [notice, setNotice] = useState<TurnNotice | null>(null);
  const [submittedAnswers, setSubmittedAnswers] = useState<ReadonlySet<string>>(() => new Set());
  const [isStopping, setIsStopping] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [didFail, setDidFail] = useState(false);
  const callbacks = useRef({ onSettled, onRejected });
  callbacks.current = { onSettled, onRejected };

  const transport = useMemo(
    () =>
      createTurnTransport(chatId, (id) => {
        turnId.current = id;
      }),
    [chatId],
  );

  const sync = useRef<() => Promise<void>>(() => Promise.resolve());

  const chat = useChat({
    id: chatId,
    messages: withoutTurnReply(opened.messages, opened.activeTurn),
    transport,
    onError: (error) => {
      // A failure inside the agent reaches the stream as the SDK's own placeholder text.
      const message = error.message === SDK_GENERIC_ERROR ? 'The agent could not complete this turn.' : describeError(error);
      setNotice({ message, canReconnect: false });
      // An HTTP rejection means the server saved nothing, so the message is handed back.
      if (error instanceof ApiError) {
        const refused = sending.current;
        sending.current = null;
        if (refused !== null) callbacks.current.onRejected(refused.draft);
      } else if (!(error instanceof TypeError)) {
        // An error event on the stream: the turn itself ended badly. (A TypeError is the network.)
        setDidFail(true);
      }
    },
    onFinish: ({ isAbort }) => {
      // An abort is this client letting go (unmount, stop, a newer rejoin); whoever caused it syncs.
      if (!isAbort && alive.current) void sync.current();
    },
  });
  const { setMessages, resumeStream, sendMessage, stop: abortStream } = chat;

  sync.current = async () => {
    const run = ++syncs.current;
    // True once the chat was closed or a newer sync started: this one must change nothing.
    const stale = (): boolean => !alive.current || run !== syncs.current;
    let state: OpenChat;
    try {
      state = await openChat(chatId);
    } catch (error) {
      if (!stale()) setNotice({ message: describeError(error), canReconnect: true });
      return;
    }
    if (stale()) return;
    turnId.current = state.activeTurn?.id ?? null;
    setMessages(withoutTurnReply(state.messages, state.activeTurn));
    // The network failed before the message arrived: it is not in the chat, so it goes back to the composer.
    const sent = sending.current;
    sending.current = null;
    if (sent !== null && !state.messages.some((message) => message.id === sent.id)) callbacks.current.onRejected(sent.draft);
    if (state.activeTurn === null) {
      rejoins.current = 0;
      setSubmittedAnswers(new Set());
      callbacks.current.onSettled();
      return;
    }
    if (rejoins.current >= MAX_AUTOMATIC_REJOINS) {
      setNotice({ message: 'The live stream was lost. The turn is still running on the server.', canReconnect: true });
      return;
    }
    rejoins.current += 1;
    if (rejoins.current > 1) {
      await new Promise((resolve) => setTimeout(resolve, 500 * rejoins.current));
      if (stale()) return;
    }
    void resumeStream();
  };

  // Rejoins the turn that was running when the chat was opened (a refresh, or another tab).
  const hadActiveTurn = opened.activeTurn !== null;
  useEffect(() => {
    alive.current = true;
    if (hadActiveTurn) void sync.current();
    return () => {
      alive.current = false;
    };
  }, [hadActiveTurn]);

  const send = useCallback(
    async (draft: Draft): Promise<void> => {
      setNotice(null);
      setDidFail(false);
      setIsUploading(true);
      const uploaded = await uploadDraft(chatId, draft).finally(() => {
        setIsUploading(false);
      });
      if (uploaded.error !== undefined) {
        setNotice({ message: describeError(uploaded.error), canReconnect: false });
        callbacks.current.onRejected(uploaded.draft);
        return;
      }
      rejoins.current = 0;
      turnId.current = null;
      const message = buildUserMessage(chatId, crypto.randomUUID(), draft.text.trim(), uploaded.attachments);
      sending.current = { id: message.id, draft: uploaded.draft };
      await sendMessage(message, { body: { attachmentIds: uploaded.attachments.map((attachment) => attachment.id) } });
    },
    [chatId, sendMessage],
  );

  const stop = useCallback(async (): Promise<void> => {
    setIsStopping(true);
    try {
      // The request may still be waiting for its headers, which carry the turn id.
      const id = turnId.current ?? (await openChat(chatId)).activeTurn?.id;
      // Aborting the fetch alone would leave the agent running: the server is told to stop.
      if (id !== undefined) await stopTurn(chatId, id);
      await abortStream();
      // Pressed before the server had created the turn: it may exist now, and must not run on.
      if (id === undefined) {
        const late = (await openChat(chatId)).activeTurn?.id;
        if (late !== undefined) await stopTurn(chatId, late);
      }
      await sync.current();
    } catch (error) {
      if (alive.current) setNotice({ message: `The turn could not be stopped. ${describeError(error)}`, canReconnect: false });
    } finally {
      if (alive.current) setIsStopping(false);
    }
  }, [chatId, abortStream]);

  const answer = useCallback(
    async (toolCallId: string, output: unknown): Promise<void> => {
      const id = turnId.current ?? (await openChat(chatId)).activeTurn?.id;
      if (id === undefined) throw new ApiError(409, 'no_pending_question', 'This question is not waiting for an answer.');
      // The open stream carries the rest of the turn. Nothing is resubmitted.
      await answerTurn(chatId, id, toolCallId, output);
      setSubmittedAnswers((current) => new Set(current).add(toolCallId));
    },
    [chatId],
  );

  const reconnect = useCallback((): void => {
    setNotice(null);
    rejoins.current = 0;
    void sync.current();
  }, []);

  const dismissNotice = useCallback((): void => {
    setNotice(null);
  }, []);

  return {
    messages: chat.messages,
    status: chat.status,
    isBusy: chat.status === 'submitted' || chat.status === 'streaming',
    isUploading,
    isStopping,
    notice,
    didFail,
    submittedAnswers,
    send,
    stop,
    answer,
    reconnect,
    dismissNotice,
  };
}
