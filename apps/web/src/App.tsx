import type { Principal } from '@/api/client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { listAgents } from '@/api/chats';
import type { Chat } from '@/api/types';
import { ErrorBoundary } from '@/components/error-boundary';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import { ChatSidebar } from '@/features/chats/ChatSidebar';
import { type TurnState, turnStateText } from '@/features/chats/turn-state';
import { useChats } from '@/features/chats/use-chats';
import { ChatScreen } from '@/features/conversation/ChatScreen';
import type { Draft } from '@/features/conversation/draft';
import { NewChatScreen } from '@/features/conversation/NewChatScreen';
import { useChatRoute } from '@/lib/router';
import { useMediaQuery } from '@/lib/use-media-query';
import { useResource } from '@/lib/use-resource';

interface AppProps {
  /** The signed-in account. Its role only shows or hides the link to the control center; the API enforces it. */
  principal: Principal;
  onSignedOut: () => void;
}

/** The three-panel workspace: chats, the conversation, and the sandbox's preview and files. */
export function App({ principal, onSignedOut }: AppProps) {
  const { chatId, navigate } = useChatRoute();
  const chats = useChats();
  const agents = useResource((signal) => listAgents(signal), []);
  const sidebarDocked = useMediaQuery('(min-width: 768px)');
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [openChatState, setOpenChatState] = useState<TurnState | null>(null);
  // First messages of chats created a moment ago, waiting for their screen to mount.
  const initialDrafts = useRef(new Map<string, Draft>());

  const openedChat = chats.data?.find((chat) => chat.id === chatId);
  const title = openedChat?.title;
  useEffect(() => {
    document.title = title === undefined ? 'Agent Workspace' : `${title} · Agent Workspace`;
  }, [title]);
  useEffect(() => {
    setOpenChatState(null);
  }, [chatId]);

  const open = useCallback(
    (target: string | null) => {
      setSidebarOpen(false);
      navigate(target);
    },
    [navigate],
  );
  const { add: addChat, refresh: refreshChats } = chats;
  const created = useCallback(
    (chat: Chat, draft: Draft) => {
      initialDrafts.current.set(chat.id, draft);
      addChat(chat);
      navigate(chat.id);
    },
    [addChat, navigate],
  );
  const takeInitialDraft = useCallback((id: string) => {
    const draft = initialDrafts.current.get(id);
    initialDrafts.current.delete(id);
    return draft;
  }, []);
  const openSidebar = sidebarDocked
    ? undefined
    : () => {
        setSidebarOpen(true);
      };

  const sidebar = (
    <ChatSidebar
      agents={agents.data}
      chats={chats}
      onSignedOut={onSignedOut}
      principal={principal}
      onDeleted={(deletedId) => {
        if (deletedId === chatId) navigate(null, { replace: true });
      }}
      onOpen={open}
      openChatId={chatId}
      openChatState={openChatState}
    />
  );

  return (
    <>
      <a
        className="sr-only rounded-lg bg-paper font-semibold text-heading focus:not-sr-only focus:fixed focus:px-3 focus:py-2 focus:top-2 focus:left-2 focus:z-50"
        href="#main"
      >
        Skip to the conversation
      </a>
      <p aria-live="polite" className="sr-only" role="status">
        {openChatState === null ? '' : `Turn: ${turnStateText(openChatState)}`}
      </p>
      <div className="flex h-full min-h-0 bg-background text-foreground">
        {sidebarDocked ? (
          <div className="h-full w-64 shrink-0 border-r lg:w-72">{sidebar}</div>
        ) : (
          <Sheet onOpenChange={setSidebarOpen} open={sidebarOpen}>
            <SheetContent className="w-80 max-w-[85vw] p-0" side="left">
              <SheetTitle className="sr-only">Chats</SheetTitle>
              <SheetDescription className="sr-only">Open, create, rename or delete a chat.</SheetDescription>
              {sidebar}
            </SheetContent>
          </Sheet>
        )}
        <main className="flex h-full min-w-0 flex-1" id="main" tabIndex={-1}>
          {/* Keyed by the chat, so opening another one from the sidebar clears a crash. */}
          <ErrorBoundary className="flex-1 bg-paper" key={chatId ?? 'new'} region="This screen">
            {chatId === null ? (
              <NewChatScreen agents={agents} onCreated={created} onOpenSidebar={openSidebar} />
            ) : (
              <ChatScreen
                agents={agents.data}
                chatId={chatId}
                key={chatId}
                listedTitle={title}
                onActivity={refreshChats}
                onNewChat={() => {
                  open(null);
                }}
                onOpenSidebar={openSidebar}
                onTurnState={setOpenChatState}
                takeInitialDraft={takeInitialDraft}
              />
            )}
          </ErrorBoundary>
        </main>
      </div>
    </>
  );
}
