import { useCallback } from 'react';
import * as chatsApi from '@/api/chats';
import type { Chat } from '@/api/types';
import { type Resource, useResource } from '@/lib/use-resource';

export type ChatList = Resource<Chat[]> & {
  reload: () => void;
  /** Re-reads the list without showing the loading state. Failures keep the current list. */
  refresh: () => void;
  add: (chat: Chat) => void;
  rename: (chatId: string, title: string) => Promise<void>;
  remove: (chatId: string) => Promise<void>;
};

/** The user's chats, newest activity first, with the operations the sidebar offers. */
export function useChats(): ChatList {
  const list = useResource<Chat[]>((signal) => chatsApi.listChats(signal), []);
  const { data, set } = list;

  const refresh = useCallback(() => {
    chatsApi.listChats().then(set, () => undefined);
  }, [set]);

  const add = useCallback(
    (chat: Chat) => {
      set([chat, ...(data ?? []).filter((existing) => existing.id !== chat.id)]);
    },
    [data, set],
  );

  const rename = useCallback(
    async (chatId: string, title: string) => {
      const renamed = await chatsApi.renameChat(chatId, title);
      set((data ?? []).map((chat) => (chat.id === chatId ? renamed : chat)));
    },
    [data, set],
  );

  const remove = useCallback(
    async (chatId: string) => {
      await chatsApi.deleteChat(chatId);
      set((data ?? []).filter((chat) => chat.id !== chatId));
    },
    [data, set],
  );

  return { ...list, refresh, add, rename, remove };
}
