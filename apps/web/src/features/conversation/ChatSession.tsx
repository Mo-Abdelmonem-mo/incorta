import { CircleAlertIcon, MessageSquareTextIcon, XIcon } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listTurns } from '@/api/chats';
import type { AgentOption, OpenChat, TurnUsage } from '@/api/types';
import { Suggestion, Suggestions } from '@/components/ai-elements/suggestion';
import { EmptyState } from '@/components/state-views';
import { Button } from '@/components/ui/button';
import type { TurnState } from '@/features/chats/turn-state';
import { AgentLabel } from './AgentPicker';
import { Composer } from './Composer';
import { type Draft, EMPTY_DRAFT } from './draft';
import { hasOpenQuestion, MessageList } from './MessageList';
import { PROMPT_SUGGESTIONS } from './suggestions';
import { useTurn } from './use-turn';

interface ChatSessionProps {
  chatId: string;
  opened: OpenChat;
  agents: ReadonlyArray<AgentOption> | undefined;
  /** The first message of a chat that was just created, handed over exactly once. */
  takeInitialDraft: () => Draft | undefined;
  onTurnState: (state: TurnState) => void;
  onSettled: () => void;
}

/** One open chat: its messages, the running turn, and the composer. */
export function ChatSession({ chatId, opened, agents, takeInitialDraft, onTurnState, onSettled }: ChatSessionProps) {
  // Bumping `version` remounts the composer with `draft` in it.
  const [seed, setSeed] = useState<{ version: number; draft: Draft }>({ version: 0, draft: EMPTY_DRAFT });
  const loadDraft = (draft: Draft): void => {
    setSeed((current) => ({ version: current.version + 1, draft }));
  };
  // What each turn used. Read when the chat opens and again when a turn ends; a failure only
  // means the lines under the answers are missing.
  const [usage, setUsage] = useState<ReadonlyArray<TurnUsage>>([]);
  const refreshUsage = useCallback(() => {
    listTurns(chatId).then(setUsage, () => undefined);
  }, [chatId]);
  useEffect(refreshUsage, [refreshUsage]);
  const usageByMessage = useMemo(() => new Map(usage.map((entry) => [entry.assistantMessageId, entry])), [usage]);
  const settled = useCallback(() => {
    refreshUsage();
    onSettled();
  }, [refreshUsage, onSettled]);
  const turn = useTurn(chatId, opened, { onSettled: settled, onRejected: loadDraft });
  const { send } = turn;

  const sendRef = useRef(send);
  sendRef.current = send;
  const takeRef = useRef(takeInitialDraft);
  takeRef.current = takeInitialDraft;
  useEffect(() => {
    // Deferred so that a development-mode remount cannot send, and then abort, the message.
    const timer = setTimeout(() => {
      const draft = takeRef.current();
      if (draft !== undefined) void sendRef.current(draft);
    }, 0);
    return () => {
      clearTimeout(timer);
    };
  }, []);

  const needsAnswer = turn.isBusy && hasOpenQuestion(turn.messages.at(-1), turn.submittedAnswers);
  let state: TurnState = 'idle';
  if (turn.status === 'submitted' || turn.isUploading) state = 'starting';
  else if (needsAnswer) state = 'needs_answer';
  else if (turn.isBusy) state = 'running';
  else if (turn.didFail) state = 'failed';
  useEffect(() => {
    onTurnState(state);
  }, [state, onTurnState]);

  // The newest turn, if it failed or was stopped before it wrote anything: it has no message.
  const newest = usage.at(-1);
  const unanswered =
    newest !== undefined && turn.messages.at(-1)?.role === 'user' && !turn.messages.some((message) => message.id === newest.assistantMessageId)
      ? newest
      : undefined;

  const isEmpty = turn.messages.length === 0 && !turn.isBusy && !turn.isUploading;
  return (
    <>
      {isEmpty ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 overflow-y-auto p-6">
          <EmptyState className="h-auto" icon={<MessageSquareTextIcon aria-hidden />} title="No messages yet">
            Describe what the agent should build or change. It works in this chat&rsquo;s own sandbox.
          </EmptyState>
          <Suggestions aria-label="Suggested prompts" className="w-full flex-wrap justify-center">
            {PROMPT_SUGGESTIONS.map((suggestion) => (
              <Suggestion
                key={suggestion}
                onClick={(text) => {
                  loadDraft({ text, attachments: [] });
                }}
                suggestion={suggestion}
              />
            ))}
          </Suggestions>
        </div>
      ) : (
        <MessageList
          chatId={chatId}
          isBusy={turn.isBusy}
          isStarting={turn.status === 'submitted' || turn.isUploading}
          messages={turn.messages}
          onAnswer={turn.answer}
          submittedAnswers={turn.submittedAnswers}
          unanswered={unanswered}
          usage={usageByMessage}
        />
      )}
      {turn.notice !== null && (
        <div className="mx-auto w-full max-w-3xl px-4 pb-2">
          <div className="flex items-start gap-2 rounded-lg border border-destructive bg-paper px-3 py-2 text-sm" role="alert">
            <CircleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
            <p className="min-w-0 flex-1 text-foreground">{turn.notice.message}</p>
            {turn.notice.canReconnect && (
              <Button onClick={turn.reconnect} size="xs" variant="outline">
                Reconnect
              </Button>
            )}
            <Button aria-label="Dismiss message" onClick={turn.dismissNotice} size="icon-xs" variant="ghost">
              <XIcon aria-hidden />
            </Button>
          </div>
        </div>
      )}
      <Composer
        initialDraft={seed.draft}
        isBusy={turn.isBusy}
        isPending={turn.isStopping || turn.isUploading}
        key={seed.version}
        onSend={(draft) => {
          void turn.send(draft);
        }}
        onStop={() => {
          void turn.stop();
        }}
        placeholder={needsAnswer ? 'Answer the question above to continue' : 'Message the agent'}
      >
        <AgentLabel agents={agents} chat={opened.chat} />
      </Composer>
    </>
  );
}
