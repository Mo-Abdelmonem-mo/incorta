import { MenuIcon, PanelRightOpenIcon } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { openChat } from '@/api/chats';
import { describeError, errorCode } from '@/api/errors';
import type { AgentOption } from '@/api/types';
import { ErrorBoundary } from '@/components/error-boundary';
import { EmptyState, ErrorState } from '@/components/state-views';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { type TurnState, TurnStateLabel } from '@/features/chats/turn-state';
import { discardSavedWorkspace } from '@/api/workspace';
import { sandboxLifecycleNote, SandboxStatusPill, savedFilesUnusable } from '@/features/workspace/SandboxStatusPill';
import { shownSandbox, useSandbox } from '@/features/workspace/use-sandbox';
import { WorkspacePanel } from '@/features/workspace/WorkspacePanel';
import { useMediaQuery } from '@/lib/use-media-query';
import { useResource } from '@/lib/use-resource';
import { cn } from '@/lib/utils';
import { ChatSession } from './ChatSession';
import type { Draft } from './draft';

interface ScreenHeaderProps {
  title: string;
  /** Shown when the chat list is not on screen (narrow windows). */
  onOpenSidebar: (() => void) | undefined;
  children?: ReactNode;
}

export function ScreenHeader({ title, onOpenSidebar, children }: ScreenHeaderProps) {
  return (
    <header className="flex h-12 shrink-0 items-center gap-2 border-b bg-paper px-3">
      {onOpenSidebar !== undefined && (
        <Button aria-label="Open chat list" onClick={onOpenSidebar} size="icon-sm" variant="ghost">
          <MenuIcon aria-hidden />
        </Button>
      )}
      <h1 className="min-w-0 flex-1 truncate font-bold text-[15px] text-heading" title={title}>
        {title}
      </h1>
      {children}
    </header>
  );
}

interface ChatScreenProps {
  chatId: string;
  /** The title from the chat list, which follows renames. */
  listedTitle: string | undefined;
  agents: ReadonlyArray<AgentOption> | undefined;
  takeInitialDraft: (chatId: string) => Draft | undefined;
  onOpenSidebar: (() => void) | undefined;
  onTurnState: (state: TurnState) => void;
  /** A turn ended: the chat list order and titles may have changed. */
  onActivity: () => void;
  onNewChat: () => void;
}

/** The centre and right panels for one chat: conversation, and the sandbox workspace. */
export function ChatScreen({ chatId, listedTitle, agents, takeInitialDraft, onOpenSidebar, onTurnState, onActivity, onNewChat }: ChatScreenProps) {
  const opened = useResource((signal) => openChat(chatId, signal), [chatId]);
  const isWide = useMediaQuery('(min-width: 1024px)');
  const [workspaceOpen, setWorkspaceOpen] = useState(isWide);
  // Counts the user's own toggles of the panel. Each control unmounts when pressed, so focus is
  // handed to the other side; nothing moves when the panel is merely open at first.
  const [toggles, setToggles] = useState(0);
  const opener = useRef<HTMLButtonElement | null>(null);
  const panel = useRef<HTMLDivElement | null>(null);
  const [discardError, setDiscardError] = useState<string | null>(null);
  const [turnState, setTurnState] = useState<TurnState>('idle');
  const [turnKey, setTurnKey] = useState(0);
  const [turnRan, setTurnRan] = useState(false);
  const isActive = turnState === 'starting' || turnState === 'running' || turnState === 'needs_answer';
  const polled = useSandbox(chatId, isActive);
  const sandbox = { ...polled, view: shownSandbox(polled.view, turnState === 'needs_answer') };
  const { refresh: refreshSandbox } = sandbox;

  const reportTurnState = useCallback(
    (state: TurnState) => {
      setTurnState(state);
      // A refused send never reaches these states, so it does not count as history.
      if (state === 'running' || state === 'needs_answer') setTurnRan(true);
      onTurnState(state);
    },
    [onTurnState],
  );
  const settle = useCallback(() => {
    setTurnKey((key) => key + 1);
    refreshSandbox();
    onActivity();
  }, [refreshSandbox, onActivity]);
  const takeDraft = useCallback(() => takeInitialDraft(chatId), [takeInitialDraft, chatId]);

  // A chat that has run a turn but has no sandbox lost it to the idle limit.
  const hasHistory = turnRan || (opened.data?.messages.length ?? 0) > 0;
  const title = listedTitle ?? opened.data?.chat.title ?? 'Chat';
  // On a narrow window the workspace replaces the conversation, which stays mounted so its
  // stream keeps running.
  const conversationHidden = workspaceOpen && !isWide;
  const lifecycleNote = sandboxLifecycleNote(sandbox.view);

  useEffect(() => {
    if (toggles === 0) return;
    if (workspaceOpen) panel.current?.querySelector<HTMLElement>('[role="tab"][data-state="active"]')?.focus();
    else opener.current?.focus();
    // Only a toggle moves focus, not a change of `workspaceOpen` for another reason.
  }, [toggles]);
  const toggleWorkspace = (open: boolean): void => {
    setWorkspaceOpen(open);
    setToggles((count) => count + 1);
  };

  return (
    <div className="flex h-full min-w-0 flex-1">
      <section aria-label="Conversation" className={cn('flex h-full min-w-0 flex-1 flex-col bg-paper', conversationHidden && 'hidden')}>
        <ScreenHeader onOpenSidebar={onOpenSidebar} title={title}>
          {opened.status === 'ready' && turnState !== 'idle' && <TurnStateLabel className="max-sm:hidden" state={turnState} />}
          {opened.status === 'ready' && <SandboxStatusPill className="max-sm:hidden" hasHistory={hasHistory} sandbox={sandbox} />}
          {!workspaceOpen && (
            <Button
              aria-expanded={false}
              aria-label="Open workspace panel (preview and files)"
              onClick={() => {
                toggleWorkspace(true);
              }}
              ref={opener}
              size="icon-sm"
              variant="ghost"
            >
              <PanelRightOpenIcon aria-hidden />
            </Button>
          )}
        </ScreenHeader>
        {opened.status === 'ready' && (
          <div className="flex items-center gap-3 border-b px-4 py-1.5 sm:hidden">
            {turnState !== 'idle' && <TurnStateLabel state={turnState} />}
            <SandboxStatusPill className="border-0 px-0" hasHistory={hasHistory} sandbox={sandbox} />
          </div>
        )}
        {opened.status === 'ready' && lifecycleNote !== null && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-4 py-1.5 text-muted-foreground text-xs" data-slot="sandbox-lifecycle" role="status">
            <p>{lifecycleNote}</p>
            {savedFilesUnusable(sandbox.view) && (
              <Button
                onClick={() => {
                  if (!window.confirm('Start this chat with an empty workspace? Its saved files will be given up. The conversation is kept.')) return;
                  setDiscardError(null);
                  void discardSavedWorkspace(chatId).then(refreshSandbox, (failure: unknown) => {
                    setDiscardError(describeError(failure));
                    refreshSandbox();
                  });
                }}
                size="sm"
                variant="outline"
              >
                Start with an empty workspace
              </Button>
            )}
          </div>
        )}
        {opened.status === 'ready' && discardError !== null && savedFilesUnusable(sandbox.view) && (
          <p className="border-b px-4 py-1.5 text-destructive text-xs" role="alert">
            Starting with an empty workspace failed. {discardError}
          </p>
        )}
        {opened.status === 'loading' && (
          <div aria-busy="true" aria-label="Loading conversation" className="mx-auto grid w-full max-w-3xl gap-4 p-6" role="status">
            <Skeleton className="ml-auto h-10 w-2/3" />
            <Skeleton className="h-24 w-full" />
            <Skeleton className="ml-auto h-10 w-1/2" />
          </div>
        )}
        {opened.status === 'error' &&
          (errorCode(opened.error) === 'chat_not_found' ? (
            <EmptyState title="Chat not found">
              <p>It may have been deleted, or it belongs to another account.</p>
              <Button className="mt-3" onClick={onNewChat} size="sm" variant="outline">
                Start a new chat
              </Button>
            </EmptyState>
          ) : (
            <ErrorState message={describeError(opened.error)} onRetry={opened.reload} title="The chat could not be loaded" />
          ))}
        {opened.status === 'ready' && (
          <ErrorBoundary className="min-h-0 flex-1" region="The conversation">
            <ChatSession
              agents={agents}
              chatId={chatId}
              key={chatId}
              onSettled={settle}
              onSwitched={onActivity}
              onTurnState={reportTurnState}
              opened={opened.data}
              takeInitialDraft={takeDraft}
            />
          </ErrorBoundary>
        )}
      </section>
      {workspaceOpen && (
        <div className={cn('h-full min-w-0', isWide ? 'w-[44%] max-w-3xl min-w-[22rem] shrink-0 border-l' : 'flex-1')} ref={panel}>
          <WorkspacePanel
            chatId={chatId}
            hasHistory={hasHistory}
            onClose={() => {
              toggleWorkspace(false);
            }}
            sandbox={sandbox}
            turnKey={turnKey}
          />
        </div>
      )}
    </div>
  );
}
