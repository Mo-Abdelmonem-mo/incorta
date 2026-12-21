import { EyeIcon, EyeOffIcon } from 'lucide-react';
import { type SyntheticEvent, useEffect, useRef, useState } from 'react';
import type { Principal } from '@/api/client';
import { describeError, errorCode } from '@/api/errors';
import { signIn } from '@/api/session';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

/** What a refused sign-in says. It never tells which of the two fields was wrong. */
export function signInFailureText(error: unknown): string {
  const code = errorCode(error);
  if (code === 'rate_limited') return 'Too many attempts. Try again later.';
  if (code === 'sign_in_failed') return 'The e-mail address or password is not right.';
  return describeError(error);
}

interface LoginPageProps {
  /** Why the page is shown, when it is not simply a first visit: "Your session has ended." */
  notice: string | null;
  onSignedIn: (principal: Principal) => void;
}

const POINTS: ReadonlyArray<[title: string, text: string]> = [
  ['A sandbox for every chat', 'The agent writes and runs code in its own isolated environment.'],
  ['Watch the work happen', 'Text, reasoning and tool calls stream in as the agent produces them.'],
  ['Files and a live preview', 'What the agent builds is next to the conversation.'],
];

/**
 * The one way in, for users and administrators alike. Nothing of the workspace is requested
 * before it succeeds; where the account lands afterwards is decided from its role.
 */
export function LoginPage({ notice, onSignedIn }: LoginPageProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [shown, setShown] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refused, setRefused] = useState(0);
  const passwordField = useRef<HTMLInputElement>(null);

  useEffect(() => {
    document.title = 'Sign in · Agent Workspace';
  }, []);
  // After a refusal the cleared password field is where typing continues. It is enabled again by then.
  useEffect(() => {
    if (refused > 0) passwordField.current?.focus();
  }, [refused]);

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (submitting) return;
    if (email.trim() === '' || password === '') {
      setError('Enter your e-mail address and password.');
      return;
    }
    setSubmitting(true);
    setError(null);
    signIn(email.trim(), password).then(onSignedIn, (failure: unknown) => {
      setError(signInFailureText(failure));
      setPassword('');
      setSubmitting(false);
      setRefused((count) => count + 1);
    });
  };

  return (
    <div className="grid h-full min-h-0 overflow-y-auto bg-background lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
      <aside aria-label="About Agent Workspace" className="hidden bg-heading p-10 text-white lg:flex lg:flex-col lg:justify-between xl:p-14">
        <p className="font-bold text-lg">Agent Workspace</p>
        <div>
          <p className="max-w-md font-bold text-3xl leading-tight">Coding agents that work in a sandbox of their own.</p>
          <ul className="mt-8 grid max-w-md gap-5">
            {POINTS.map(([title, text]) => (
              <li className="border-white/25 border-l-2 pl-4" key={title}>
                <p className="font-semibold">{title}</p>
                <p className="mt-0.5 text-sm text-white/80">{text}</p>
              </li>
            ))}
          </ul>
        </div>
        <p className="text-sm text-white/70">Accounts are created by an administrator.</p>
      </aside>
      <main className="grid place-items-center p-4 sm:p-8" id="main">
        <form aria-labelledby="sign-in-title" className="grid w-full max-w-sm gap-4 rounded-2xl border bg-paper p-6 sm:p-8" noValidate onSubmit={submit}>
          <div>
            <p className="font-bold text-heading text-sm lg:hidden">Agent Workspace</p>
            <h1 className="mt-1 font-bold text-2xl text-heading lg:mt-0" id="sign-in-title">
              Sign in
            </h1>
            <p className="mt-1 text-muted-foreground text-sm">Use the account an administrator gave you.</p>
          </div>
          {notice !== null && (
            <p className="rounded-lg border bg-background px-3 py-2 text-foreground text-sm" role="status">
              {notice}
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
            <div className="flex gap-2">
              <Input
                aria-describedby={error === null ? undefined : 'sign-in-error'}
                aria-invalid={error !== null}
                autoComplete="current-password"
                className="min-w-0 flex-1"
                disabled={submitting}
                id="sign-in-password"
                maxLength={1000}
                onChange={(event) => {
                  setPassword(event.target.value);
                }}
                ref={passwordField}
                type={shown ? 'text' : 'password'}
                value={password}
              />
              <Button
                aria-label="Show password"
                aria-pressed={shown}
                disabled={submitting}
                onClick={() => {
                  setShown((current) => !current);
                }}
                size="icon"
                type="button"
                variant="outline"
              >
                {shown ? <EyeOffIcon aria-hidden /> : <EyeIcon aria-hidden />}
              </Button>
            </div>
            {error !== null && (
              <p className="text-destructive text-sm" id="sign-in-error" role="alert">
                {error}
              </p>
            )}
          </div>
          <Button disabled={submitting} type="submit">
            {submitting ? 'Signing in...' : 'Sign in'}
          </Button>
          <p className="text-muted-foreground text-xs">
            No account, or a forgotten password? Ask an administrator: there is no self-service registration or reset.
          </p>
        </form>
      </main>
    </div>
  );
}
