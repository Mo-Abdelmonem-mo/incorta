import { useCallback, useMemo, useSyncExternalStore } from 'react';

const CHAT_PATH = /^\/c\/([^/]+)\/?$/;
const ADMIN_PATH = /^\/admin(?:\/([^/]*))?\/?$/;
const NAVIGATED = 'incorta:navigate';

export const chatPath = (chatId: string | null): string => (chatId === null ? '/' : `/c/${encodeURIComponent(chatId)}`);

/** The control center's screens. */
export const ADMIN_SCREENS = ['overview', 'agents', 'providers', 'routing', 'skills', 'playground', 'users', 'limits'] as const;
export type AdminScreen = (typeof ADMIN_SCREENS)[number];

export const adminPath = (screen: AdminScreen): string => (screen === 'overview' ? '/admin' : `/admin/${screen}`);

export type Route = { kind: 'workspace' } | { kind: 'admin'; screen: AdminScreen };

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

/** Which part of the app a path belongs to. An unknown path under `/admin` is the overview. */
export function routeFromPath(pathname: string): Route {
  const match = ADMIN_PATH.exec(pathname);
  if (match === null) return { kind: 'workspace' };
  const screen = ADMIN_SCREENS.find((candidate) => candidate === match[1]);
  return { kind: 'admin', screen: screen ?? 'overview' };
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener('popstate', onChange);
  window.addEventListener(NAVIGATED, onChange);
  return () => {
    window.removeEventListener('popstate', onChange);
    window.removeEventListener(NAVIGATED, onChange);
  };
}

/** Moves to a path of this app without loading the page again. */
export function navigateTo(path: string, options: { replace?: boolean } = {}): void {
  if (path === window.location.pathname) return;
  if (options.replace === true) window.history.replaceState(null, '', path);
  else window.history.pushState(null, '', path);
  window.dispatchEvent(new Event(NAVIGATED));
}

const usePathname = (): string => useSyncExternalStore(subscribe, () => window.location.pathname);

/** The part of the app the address bar points at. */
export function useRoute(): Route {
  const pathname = usePathname();
  return useMemo(() => routeFromPath(pathname), [pathname]);
}

/** The open chat, kept in the address bar so a chat can be linked to and survives a refresh. */
export function useChatRoute(): { chatId: string | null; navigate: (chatId: string | null, options?: { replace?: boolean }) => void } {
  const pathname = usePathname();
  const navigate = useCallback((chatId: string | null, options: { replace?: boolean } = {}) => {
    navigateTo(chatPath(chatId), options);
  }, []);
  return { chatId: chatIdFromPath(pathname), navigate };
}

/** Whether a click should be left to the browser (new tab, new window, download). */
export const isPlainClick = (event: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }): boolean =>
  event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
