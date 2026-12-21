import { type SyntheticEvent, useState } from 'react';
import type { Principal } from '@/api/client';
import { describeError, errorCode } from '@/api/errors';
import { signIn } from '@/api/session';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { chatPath, isPlainClick, navigateTo } from '@/lib/router';

/** What a refused sign-in says. It never tells which of the two fields was wrong. */
export function signInFailureText(error: unknown): string {
  const code = errorCode(error);
  if (code === 'rate_limited') return 'Too many attempts. Try again later.';
  if (code === 'sign_in_failed') return 'The e-mail address or password is not right.';
  return describeError(error);
}

interface SignInFormProps {
  /** The account this browser has now, when it is a signed-in one without administrator rights. */
  currentEmail: string | null;
  onSignedIn: (principal: Principal) => void;
}

/** The gate in front of the control center. Shown to everyone who is not an administrator. */
export function SignInForm({ currentEmail, onSignedIn }: SignInFormProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (submitting) return;
    if (email.trim() === '' || password === '') {
      setError('Enter your e-mail address and password.');
      return;
    }
    setSubmitting(true);
    setError(null);
    // An account without administrator rights also signs in; the gate then names it and stays closed.
    signIn(email.trim(), password).then(onSignedIn, (failure: unknown) => {
        setError(signInFailureText(failure));
        setPassword('');
      setSubmitting(false);
    });
  };

  return (
    <main className="grid h-full place-items-center overflow-y-auto bg-background p-4" id="main">
      <form aria-labelledby="sign-in-title" className="grid w-full max-w-sm gap-4 rounded-2xl border bg-paper p-6" noValidate onSubmit={submit}>
        <div>
          <p className="font-semibold text-muted-foreground text-xs">Agent Workspace</p>
          <h1 className="mt-1 font-bold text-heading text-xl" id="sign-in-title">
            Sign in to the Control Center
          </h1>
          <p className="mt-1 text-muted-foreground text-sm">Only administrators can open it. Chats need no sign-in.</p>
        </div>
        {currentEmail !== null && (
          <p className="rounded-lg border px-3 py-2 text-foreground text-sm" role="status">
            {currentEmail} is not an administrator. Sign in with an administrator account.
          </p>
        )}
        <div className="grid gap-1.5">
          <label className="font-semibold text-sm" htmlFor="sign-in-email">
            E-mail address
          </label>
          <Input
            aria-describedby={error === null ? undefined : 'sign-in-error'}
            aria-invalid={error !== null}
            autoCapitalize="none"
            autoComplete="username"
            autoFocus
            disabled={submitting}
            id="sign-in-email"
            maxLength={200}
            onChange={(event) => {
              setEmail(event.target.value);
            }}
            spellCheck={false}
            type="email"
            value={email}
          />
        </div>
        <div className="grid gap-1.5">
          <label className="font-semibold text-sm" htmlFor="sign-in-password">
            Password
          </label>
          <Input
            aria-describedby={error === null ? undefined : 'sign-in-error'}
            aria-invalid={error !== null}
            autoComplete="current-password"
            disabled={submitting}
            id="sign-in-password"
            maxLength={1000}
            onChange={(event) => {
              setPassword(event.target.value);
            }}
            type="password"
            value={password}
          />
          {error !== null && (
            <p className="text-destructive text-sm" id="sign-in-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <Button disabled={submitting} type="submit">
          {submitting ? 'Signing in...' : 'Sign in'}
        </Button>
        <a
          className="justify-self-start font-semibold text-heading text-sm underline"
          href={chatPath(null)}
          onClick={(event) => {
            if (!isPlainClick(event)) return;
            event.preventDefault();
            navigateTo(chatPath(null));
          }}
        >
          Back to the workspace
        </a>
      </form>
    </main>
  );
}
