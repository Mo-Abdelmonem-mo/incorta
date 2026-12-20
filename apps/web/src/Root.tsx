import { useCallback } from 'react';
import { ensureSession, type Principal } from '@/api/client';
import { describeError } from '@/api/errors';
import { ErrorState } from '@/components/state-views';
import { Skeleton } from '@/components/ui/skeleton';
import { TooltipProvider } from '@/components/ui/tooltip';
import { AdminApp } from '@/features/admin/AdminApp';
import { useRoute } from '@/lib/router';
import { useResource } from '@/lib/use-resource';
import { App } from './App';

/**
 * Knows who the browser is, then shows the workspace or the control center.
 *
 * Signing in or out gives the browser another account. Both parts are keyed by the account,
 * so everything loaded for the previous one (the chat list above all) is dropped and loaded
 * again. The role is used only to decide what to show; the API checks it on every request.
 */
export function Root() {
  const route = useRoute();
  const session = useResource<Principal>(() => ensureSession(), []);
  const { set, reload } = session;
  const signedIn = useCallback(
    (principal: Principal) => {
      set(principal);
    },
    [set],
  );

  if (session.status === 'loading') {
    return (
      <div aria-busy="true" aria-label="Loading" className="grid h-full place-items-center bg-background" role="status">
        <Skeleton className="h-10 w-56" />
      </div>
    );
  }
  if (session.status === 'error') {
    return <ErrorState className="bg-background" message={describeError(session.error)} onRetry={reload} title="The app could not start" />;
  }
  const principal = session.data;
  return (
    <TooltipProvider>
      {route.kind === 'admin' ? (
        <AdminApp key={principal.userId} onSessionEnded={reload} onSignedIn={signedIn} principal={principal} screen={route.screen} />
      ) : (
        <App isAdmin={principal.role === 'admin'} key={principal.userId} />
      )}
    </TooltipProvider>
  );
}
