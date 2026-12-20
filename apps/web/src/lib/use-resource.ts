import { useCallback, useEffect, useState } from 'react';

export type Resource<T> =
  | { status: 'loading'; data: undefined; error: undefined }
  | { status: 'ready'; data: T; error: undefined }
  | { status: 'error'; data: undefined; error: unknown };

const LOADING = { status: 'loading', data: undefined, error: undefined } as const;

/**
 * Loads a value and reloads it when a dependency changes or `reload` is called. A response
 * that arrives after a newer request started is ignored.
 */
export function useResource<T>(
  load: (signal: AbortSignal) => Promise<T>,
  deps: ReadonlyArray<unknown>,
): Resource<T> & { reload: () => void; set: (data: T) => void } {
  const [state, setState] = useState<Resource<T>>(LOADING);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setState(LOADING);
    load(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setState({ status: 'ready', data, error: undefined });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setState({ status: 'error', data: undefined, error });
      },
    );
    return () => {
      controller.abort();
    };
    // `load` is expected to close over exactly `deps`.
  }, [...deps, attempt]);

  const reload = useCallback(() => {
    setAttempt((current) => current + 1);
  }, []);
  const set = useCallback((data: T) => {
    setState({ status: 'ready', data, error: undefined });
  }, []);
  return { ...state, reload, set };
}
