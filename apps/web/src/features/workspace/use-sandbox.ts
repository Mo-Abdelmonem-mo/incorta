import { useCallback, useEffect, useRef, useState } from 'react';
import { getSandbox } from '@/api/workspace';
import type { SandboxView } from '@/api/types';

const IDLE_INTERVAL_MS = 3000;
const ACTIVE_INTERVAL_MS = 1500;

export interface SandboxState {
  /** The last status the server reported. `null` until the first answer. */
  view: SandboxView | null;
  /** Set while the status cannot be read. The last known `view` is kept. */
  error: unknown;
  refresh: () => void;
}

/** The sandbox as it can be shown: one whose agent has just asked a question is running, whatever the last poll said. */
export function shownSandbox(view: SandboxView | null, asking: boolean): SandboxView | null {
  return asking && view?.status === 'starting' ? { ...view, status: 'ready' } : view;
}

/** Polls the chat's sandbox status: faster while a turn runs, not at all while the tab is hidden. */
export function useSandbox(chatId: string, active: boolean): SandboxState {
  const [view, setView] = useState<SandboxView | null>(null);
  const [error, setError] = useState<unknown>(undefined);
  const poll = useRef<() => void>(() => undefined);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;

    const run = (): void => {
      clearTimeout(timer);
      timer = setTimeout(run, active ? ACTIVE_INTERVAL_MS : IDLE_INTERVAL_MS);
      if (inFlight || document.hidden) return;
      inFlight = true;
      getSandbox(chatId, controller.signal)
        .then(
          (next) => {
            // Unchanged answers keep the same object, so nothing re-renders every few seconds.
            setView((current) =>
              current?.status === next.status &&
              current.previewLive === next.previewLive &&
              current.lifecycle?.state === next.lifecycle?.state &&
              current.lifecycle?.savedAt === next.lifecycle?.savedAt &&
              current.lifecycle?.error === next.lifecycle?.error
                ? current
                : next,
            );
            setError(undefined);
          },
          (failure: unknown) => {
            if (!controller.signal.aborted) setError(failure);
          },
        )
        .finally(() => {
          inFlight = false;
        });
    };
    poll.current = run;
    run();
    document.addEventListener('visibilitychange', run);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', run);
    };
  }, [chatId, active]);

  const refresh = useCallback(() => {
    poll.current();
  }, []);
  return { view, error, refresh };
}
