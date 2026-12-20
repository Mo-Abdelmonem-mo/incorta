import { useEffect, useState } from 'react';

interface HealthReport {
  status: 'ok' | 'degraded';
  checks: Record<string, 'up' | 'down'>;
}

type HealthState =
  | { kind: 'loading' }
  | { kind: 'loaded'; report: HealthReport }
  | { kind: 'unreachable' };

/**
 * Foundation screen: confirms the browser reaches the API and the API reaches its
 * infrastructure. The workspace UI (shadcn/ui, AI Elements, useChat) replaces it next.
 */
export function App() {
  const [health, setHealth] = useState<HealthState>({ kind: 'loading' });

  useEffect(() => {
    const abort = new AbortController();
    fetch('/api/health', { signal: abort.signal })
      .then(async (response) => {
        setHealth({ kind: 'loaded', report: (await response.json()) as HealthReport });
      })
      .catch(() => {
        if (!abort.signal.aborted) setHealth({ kind: 'unreachable' });
      });
    return () => {
      abort.abort();
    };
  }, []);

  return (
    <main>
      <h1>Agent Workspace</h1>
      {health.kind === 'loading' && <p role="status">Checking services…</p>}
      {health.kind === 'unreachable' && <p role="alert">The API is not reachable. Is `pnpm dev` running?</p>}
      {health.kind === 'loaded' && (
        <ul aria-label="Service status">
          {Object.entries(health.report.checks).map(([name, state]) => (
            <li key={name}>
              {name}: {state}
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
