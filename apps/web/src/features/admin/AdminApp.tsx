import { ArrowLeftIcon, LogOutIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { Principal } from '@/api/client';
import { describeError } from '@/api/errors';
import { signOut } from '@/api/session';
import { ErrorBoundary } from '@/components/error-boundary';
import { Button } from '@/components/ui/button';
import { ADMIN_SCREENS, type AdminScreen, adminPath, chatPath, isPlainClick, navigateTo } from '@/lib/router';
import { cn } from '@/lib/utils';
import { AgentsScreen } from './AgentsScreen';
import { LimitsScreen } from './LimitsScreen';
import { OverviewScreen } from './OverviewScreen';
import { AdminSessionContext } from './parts';
import { PlaygroundScreen } from './PlaygroundScreen';
import { SignInForm } from './SignInForm';

const SCREEN_LABELS: Readonly<Record<AdminScreen, string>> = {
  overview: 'Overview',
  agents: 'Agents & Models',
  playground: 'Playground',
  limits: 'Limits & Security',
};

interface AdminAppProps {
  principal: Principal;
  screen: AdminScreen;
  onSignedIn: (principal: Principal) => void;
  /** The session ended or lost its rights: ask the server who this browser is now. */
  onSessionEnded: () => void;
}

/**
 * The control center: four screens behind a sign-in. Nothing under `/api/admin` is requested
 * unless the session says administrator, and the API checks the role again on every request.
 */
export function AdminApp({ principal, screen, onSignedIn, onSessionEnded }: AdminAppProps) {
  const isAdmin = principal.role === 'admin';
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);

  useEffect(() => {
    document.title = isAdmin ? `${SCREEN_LABELS[screen]} · Control Center` : 'Sign in · Control Center';
  }, [isAdmin, screen]);

  if (!isAdmin) return <SignInForm currentEmail={principal.email} onSignedIn={onSignedIn} />;

  const leave = (): void => {
    setSigningOut(true);
    setSignOutError(null);
    signOut().then(onSessionEnded, (failure: unknown) => {
      setSignOutError(describeError(failure));
      setSigningOut(false);
    });
  };

  return (
    <AdminSessionContext.Provider value={onSessionEnded}>
      <a
        className="sr-only rounded-lg bg-paper px-3 py-2 font-semibold text-heading focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50"
        href="#main"
      >
        Skip to the content
      </a>
      <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
        <header className="shrink-0 border-b bg-paper">
          <div className="mx-auto flex w-full max-w-7xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5">
            <p className="font-bold text-base text-heading">AI Control Center</p>
            <div className="ml-auto flex min-w-0 flex-wrap items-center gap-2">
              <p className="min-w-0 truncate text-muted-foreground text-sm">
                <span className="sr-only">Signed in as </span>
                {principal.email}
              </p>
              <Button asChild size="sm" variant="ghost">
                <a
                  href={chatPath(null)}
                  onClick={(event) => {
                    if (!isPlainClick(event)) return;
                    event.preventDefault();
                    navigateTo(chatPath(null));
                  }}
                >
                  <ArrowLeftIcon aria-hidden />
                  Workspace
                </a>
              </Button>
              <Button disabled={signingOut} onClick={leave} size="sm" variant="outline">
                <LogOutIcon aria-hidden />
                {signingOut ? 'Signing out...' : 'Sign out'}
              </Button>
            </div>
          </div>
          {signOutError !== null && (
            <p className="mx-auto w-full max-w-7xl px-4 pb-2 text-destructive text-sm" role="alert">
              Signing out failed. {signOutError}
            </p>
          )}
          <nav aria-label="Control Center" className="mx-auto w-full max-w-7xl overflow-x-auto px-4">
            <ul className="flex gap-1">
              {ADMIN_SCREENS.map((candidate) => {
                const current = candidate === screen;
                return (
                  <li key={candidate}>
                    <a
                      aria-current={current ? 'page' : undefined}
                      className={cn(
                        '-mb-px block whitespace-nowrap border-b-2 px-3 py-2 font-semibold text-sm',
                        current ? 'border-primary text-heading' : 'border-transparent text-muted-foreground hover:text-heading',
                      )}
                      href={adminPath(candidate)}
                      onClick={(event) => {
                        if (!isPlainClick(event)) return;
                        event.preventDefault();
                        navigateTo(adminPath(candidate));
                      }}
                    >
                      {SCREEN_LABELS[candidate]}
                    </a>
                  </li>
                );
              })}
            </ul>
          </nav>
        </header>
        <main className="min-h-0 flex-1 overflow-y-auto" id="main" tabIndex={-1}>
          <div className="mx-auto grid w-full max-w-7xl gap-4 px-4 py-5">
            {/* Keyed by the screen, so moving to another one clears a crash. */}
            <ErrorBoundary className="rounded-2xl border bg-paper py-10" key={screen} region="This screen">
              {screen === 'overview' && <OverviewScreen />}
              {screen === 'agents' && <AgentsScreen />}
              {screen === 'playground' && <PlaygroundScreen />}
              {screen === 'limits' && <LimitsScreen />}
            </ErrorBoundary>
          </div>
        </main>
      </div>
    </AdminSessionContext.Provider>
  );
}
