import { useEffect, useState } from 'react';
import type { Principal } from '@/api/client';
import { describeError } from '@/api/errors';
import { signOut } from '@/api/session';
import { PasswordForm } from './PasswordForm';

interface ChoosePasswordPageProps {
  principal: Principal;
  /** The password was replaced: the same session may now use the workspace. */
  onChanged: () => void;
  onSignedOut: () => void;
}

/**
 * All that an account sees while its password is one an administrator handed out. The API
 * refuses everything else until it is replaced; this page is how that is done.
 */
export function ChoosePasswordPage({ principal, onChanged, onSignedOut }: ChoosePasswordPageProps) {
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    document.title = 'Choose your password · Agent Workspace';
  }, []);

  const leave = (): void => {
    setError(null);
    signOut().then(onSignedOut, (failure: unknown) => {
      setError(describeError(failure));
    });
  };

  return (
    <main className="grid h-full min-h-0 place-items-center overflow-y-auto bg-background p-4 sm:p-8" id="main">
      <div className="w-full max-w-sm rounded-2xl border bg-paper p-6 sm:p-8">
        <PasswordForm currentLabel="Password you were given" onChanged={onChanged} secondary={{ label: 'Sign out', onClick: leave }}>
          <div>
            <p className="font-bold text-heading text-sm">Agent Workspace</p>
            <h1 className="mt-1 font-bold text-2xl text-heading">Choose your password</h1>
            <p className="mt-1 text-muted-foreground text-sm">
              An administrator knows the password you were given. Replace it to start using the workspace as{' '}
              <span className="break-all font-semibold text-foreground">{principal.email}</span>.
            </p>
          </div>
        </PasswordForm>
        {error !== null && (
          <p className="mt-3 text-destructive text-sm" role="alert">
            Signing out failed. {error}
          </p>
        )}
      </div>
    </main>
  );
}
