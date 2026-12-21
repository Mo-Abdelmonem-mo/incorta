import { useCallback, useEffect, useRef, useState } from 'react';
import { openPreviewSession } from '@/api/workspace';

/** If the address cannot be had, ask again this often. */
const RETRY_MS = 10_000;
const MIN_RENEW_MS = 15_000;

export interface PreviewSessionState {
  /** The preview's address on the gateway. `null` until the server has given one. */
  url: string | null;
  /** Set while no address can be had. */
  error: unknown;
  retry: () => void;
}

/**
 * Keeps a preview address for the chat while `wanted`: asks for one, and asks again at half
 * of its lifetime. The server answers with the same address as long as it is in use, so the
 * frame is not reloaded; a new address only comes after the old one has ended.
 */
export function usePreviewSession(chatId: string, wanted: boolean): PreviewSessionState {
  const [state, setState] = useState<{ chatId: string; url: string | null; error: unknown }>({ chatId, url: null, error: undefined });
  const ask = useRef<() => void>(() => undefined);

  useEffect(() => {
    if (!wanted) return undefined;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const run = (): void => {
      clearTimeout(timer);
      openPreviewSession(chatId, controller.signal).then(
        (session) => {
          setState((current) => (current.chatId === chatId && current.url === session.url && current.error === undefined ? current : { chatId, url: session.url, error: undefined }));
          const remaining = new Date(session.expiresAt).getTime() - Date.now();
          timer = setTimeout(run, Math.max(MIN_RENEW_MS, remaining / 2));
        },
        (failure: unknown) => {
          if (controller.signal.aborted) return;
          // The address that was in use may have ended with whatever went wrong; it is not shown further.
          setState({ chatId, url: null, error: failure });
          timer = setTimeout(run, RETRY_MS);
        },
      );
    };
    ask.current = run;
    run();
    // A tab that was asleep may have let its address run out.
    const onVisible = (): void => {
      if (!document.hidden) run();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [chatId, wanted]);

  const retry = useCallback(() => {
    ask.current();
  }, []);
  // An address belongs to one chat: what was held for another is never shown.
  const own = state.chatId === chatId;
  return { url: own ? state.url : null, error: own ? state.error : undefined, retry };
}
