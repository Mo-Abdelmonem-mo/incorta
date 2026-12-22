import { useCallback, useEffect, useState } from 'react';
import { currentSession, onSessionEnded, type Principal } from '@/api/client';
import { describeError } from '@/api/errors';
import { ErrorState } from '@/components/state-views';
import { Skeleton } from '@/components/ui/skeleton';
import { TooltipProvider } from '@/components/ui/tooltip';
import { AdminApp } from '@/features/admin/AdminApp';
import { ChoosePasswordPage } from '@/features/auth/ChoosePasswordPage';
import { LoginPage } from '@/features/auth/LoginPage';
import { adminPath, chatPath, navigateTo, useRoute } from '@/lib/router';
import { useResource } from '@/lib/use-resource';
import { App } from './App';

const ENDED = 'Your session has ended. Sign in again to continue.';

/**
 * Knows who the browser is signed in as, and shows the sign-in page to everyone who is not.
 * Nothing of the workspace or the control center is rendered, or requested, without a session.
 *
 * Both parts are keyed by the account, so everything loaded for a previous one (the chat list
 * above all) is dropped. The role only decides what to show; the API checks it on every request.
 */
export function Root() {
  const route = useRoute();
  const session = useResource<Principal | null>((signal) => currentSession(signal), []);
  const { set } = session;
  const [notice, setNotice] = useState<string | null>(null);
  const principal = session.status === 'ready' ? session.data : null;
  const signedInAs = principal?.userId;

  // Any request that finds the session gone (expired, revoked, account disabled) lands here.
  useEffect(() => {
    if (signedInAs === undefined) return;
    return onSessionEnded(() => {
      setNotice(ENDED);
      set(null);
    });
  }, [signedInAs, set]);

  // The control center is for administrators; anyone else asking for it gets the workspace.
  const misplaced = principal !== null && principal.role !== 'admin' && route.kind === 'admin';
  useEffect(() => {
    if (misplaced) navigateTo(chatPath(null), { replace: true });
  }, [misplaced]);

  const signedIn = useCallback(
    (next: Principal) => {
      setNotice(null);
      set(next);
      // Administrators start in the control center, everyone else in the workspace.
      if (next.role === 'admin' && window.location.pathname === '/') navigateTo(adminPath('overview'), { replace: true });
    },
    [set],
  );
  const signedOut = useCallback(() => {
    setNotice(null);
    set(null);
  }, [set]);

  if (session.status === 'loading') {
    return (
      <div aria-busy="true" aria-label="Loading" className="grid h-full place-items-center bg-background" role="status">
        <Skeleton className="h-10 w-56" />
      </div>
    );
  }
  if (session.status === 'error') {
    return <ErrorState className="bg-background" message={describeError(session.error)} onRetry={session.reload} title="The app could not start" />;
  }
  if (principal === null) return <LoginPage notice={notice} onSignedIn={signedIn} />;
  if (principal.mustChangePassword === true) {
    return (
      <ChoosePasswordPage
        onChanged={() => {
          signedIn({ userId: principal.userId, role: principal.role, email: principal.email });
        }}
        onSignedOut={signedOut}
        principal={principal}
      />
    );
  }
  return (
    <TooltipProvider>
      {route.kind === 'admin' && principal.role === 'admin' ? (
        <AdminApp key={principal.userId} onSignedOut={signedOut} principal={principal} screen={route.screen} />
      ) : (
        <App key={principal.userId} onSignedOut={signedOut} principal={principal} />
      )}
    </TooltipProvider>
  );
}
