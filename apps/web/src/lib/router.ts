import { useCallback, useSyncExternalStore } from 'react';

const CHAT_PATH = /^\/c\/([^/]+)\/?$/;
const NAVIGATED = 'incorta:navigate';

export const chatPath = (chatId: string | null): string => (chatId === null ? '/' : `/c/${encodeURIComponent(chatId)}`);

/** The chat id in a path such as `/c/<id>`, or `null` for any other path. */
export function chatIdFromPath(pathname: string): string | null {
  const match = CHAT_PATH.exec(pathname);
  if (match?.[1] === undefined) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener('popstate', onChange);
  window.addEventListener(NAVIGATED, onChange);
  return () => {
    window.removeEventListener('popstate', onChange);
    window.removeEventListener(NAVIGATED, onChange);
  };
}

/** The open chat, kept in the address bar so a chat can be linked to and survives a refresh. */
export function useChatRoute(): { chatId: string | null; navigate: (chatId: string | null, options?: { replace?: boolean }) => void } {
  const pathname = useSyncExternalStore(subscribe, () => window.location.pathname);
  const navigate = useCallback((chatId: string | null, options: { replace?: boolean } = {}) => {
    const path = chatPath(chatId);
    if (path === window.location.pathname) return;
    if (options.replace === true) window.history.replaceState(null, '', path);
    else window.history.pushState(null, '', path);
    window.dispatchEvent(new Event(NAVIGATED));
  }, []);
  return { chatId: chatIdFromPath(pathname), navigate };
}
