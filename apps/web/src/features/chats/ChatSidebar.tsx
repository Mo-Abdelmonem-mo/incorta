import { EllipsisIcon, MessagesSquareIcon, PencilIcon, PlusIcon, SlidersHorizontalIcon, Trash2Icon } from 'lucide-react';
import { useState } from 'react';
import type { Principal } from '@/api/client';
import { describeError } from '@/api/errors';
import type { AgentOption, Chat } from '@/api/types';
import { EmptyState, ErrorState } from '@/components/state-views';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Skeleton } from '@/components/ui/skeleton';
import { adminPath, chatPath, isPlainClick as plainClick, navigateTo } from '@/lib/router';
import { AccountMenu } from '@/features/auth/AccountMenu';
import { cn } from '@/lib/utils';
import { describeChatAgent } from './agents';
import { DeleteChatDialog, RenameChatDialog } from './ChatDialogs';
import { type TurnState, TurnStateLabel } from './turn-state';
import type { ChatList } from './use-chats';

interface ChatSidebarProps {
  chats: ChatList;
  agents: ReadonlyArray<AgentOption> | undefined;
  openChatId: string | null;
  /** Known only for the open chat: the chat list itself carries no turn state. */
  openChatState: TurnState | null;
  /** The signed-in account. An administrator also gets the link to the control center. */
  principal: Principal;
  onSignedOut: () => void;
  onOpen: (chatId: string | null) => void;
  onDeleted: (chatId: string) => void;
}

export function ChatSidebar({ chats, agents, openChatId, openChatState, principal, onSignedOut, onOpen, onDeleted }: ChatSidebarProps) {
  const [renaming, setRenaming] = useState<Chat | null>(null);
  const [deleting, setDeleting] = useState<Chat | null>(null);

  return (
    <nav aria-label="Chats" className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex items-center justify-between gap-2 px-4 pt-4 pb-3">
        <p className="font-bold text-heading text-base">Agent Workspace</p>
      </div>
      <div className="px-3 pb-3">
        <Button asChild className="w-full justify-start" variant="outline">
          <a
            href={chatPath(null)}
            onClick={(event) => {
              if (!plainClick(event)) return;
              event.preventDefault();
              onOpen(null);
            }}
          >
            <PlusIcon aria-hidden />
            New chat
          </a>
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {chats.status === 'loading' && (
          <div aria-busy="true" aria-label="Loading chats" className="grid gap-2 px-1" role="status">
            {[0, 1, 2, 3].map((row) => (
              <Skeleton className="h-12 w-full" key={row} />
            ))}
          </div>
        )}
        {chats.status === 'error' && (
          <ErrorState className="h-auto py-8" message={describeError(chats.error)} onRetry={chats.reload} title="Chats could not be loaded" />
        )}
        {chats.status === 'ready' && chats.data.length === 0 && (
          <EmptyState className="h-auto py-8" icon={<MessagesSquareIcon aria-hidden />} title="No chats yet">
            Your chats appear here. Each one keeps its own agent, history and sandbox.
          </EmptyState>
        )}
        {chats.status === 'ready' && chats.data.length > 0 && (
          <ul className="flex flex-col gap-0.5">
            {chats.data.map((chat) => {
              const isOpen = chat.id === openChatId;
              const { agent, model } = describeChatAgent(chat, agents);
              return (
                <li
                  className={cn(
                    'flex min-w-0 items-start gap-1 rounded-lg border border-transparent pr-1',
                    isOpen ? 'border-border bg-paper' : 'hover:bg-accent',
                  )}
                  key={chat.id}
                >
                  <a
                    aria-current={isOpen ? 'page' : undefined}
                    className="min-w-0 flex-1 rounded-lg px-3 py-2"
                    href={chatPath(chat.id)}
                    onClick={(event) => {
                      if (!plainClick(event)) return;
                      event.preventDefault();
                      onOpen(chat.id);
                    }}
                  >
                    <span className={cn('block truncate text-sm', isOpen ? 'font-bold text-heading' : 'font-semibold text-foreground')} title={chat.title}>
                      {chat.title}
                    </span>
                    <span className="mt-0.5 flex items-center gap-2 text-muted-foreground text-xs">
                      <span className="truncate">
                        {agent} · {model}
                      </span>
                      {isOpen && openChatState !== null && openChatState !== 'idle' && (
                        <TurnStateLabel className="shrink-0" state={openChatState} />
                      )}
                    </span>
                  </a>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button aria-label={`Actions for ${chat.title}`} className="mt-1.5 shrink-0 text-muted-foreground" size="icon-sm" variant="ghost">
                        <EllipsisIcon aria-hidden />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem
                        onSelect={() => {
                          setRenaming(chat);
                        }}
                      >
                        <PencilIcon aria-hidden />
                        Rename
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onSelect={() => {
                          setDeleting(chat);
                        }}
                        variant="destructive"
                      >
                        <Trash2Icon aria-hidden />
                        Delete
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-1 border-t px-3 py-3">
        {principal.role === 'admin' && (
          <Button asChild className="w-full justify-start" variant="ghost">
            <a
              href={adminPath('overview')}
              onClick={(event) => {
                if (!plainClick(event)) return;
                event.preventDefault();
                navigateTo(adminPath('overview'));
              }}
            >
              <SlidersHorizontalIcon aria-hidden />
              Control Center
            </a>
          </Button>
        )}
        <AccountMenu onSignedOut={onSignedOut} principal={principal} />
      </div>
      {renaming !== null && (
        <RenameChatDialog
          chat={renaming}
          onClose={() => {
            setRenaming(null);
          }}
          onRename={(title) => chats.rename(renaming.id, title)}
        />
      )}
      {deleting !== null && (
        <DeleteChatDialog
          chat={deleting}
          onClose={() => {
            setDeleting(null);
          }}
          onDelete={async () => {
            await chats.remove(deleting.id);
            onDeleted(deleting.id);
          }}
        />
      )}
    </nav>
  );
}
