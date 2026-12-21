import { CheckIcon, CopyIcon, EllipsisIcon } from 'lucide-react';
import { type SyntheticEvent, useEffect, useRef, useState } from 'react';
import { createUser, getUsers, resetUserPassword, revokeUserSessions, setUserEnabled, type UserAccount, type UsersView } from '@/api/admin';
import { errorCode } from '@/api/errors';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { formatCount, formatDateTime, formatUsd } from '@/lib/format';
import { cn } from '@/lib/utils';
import { DataTable, EmptyRow, FieldNote, NUM, PageHeader, ResourceView, Section, Tag, TD, TH, useAdminFailure, useRefreshable } from './parts';

/** A password the server made, to hand to its owner. It is in this browser's memory only until the panel is closed. */
interface Issued {
  email: string;
  password: string;
  reason: 'created' | 'reset';
}

type Action = { kind: 'disable' | 'enable' | 'reset' | 'revoke'; user: UserAccount };

const ACTIONS: Readonly<Record<Action['kind'], { title: (email: string) => string; text: string; confirm: string; busy: string; destructive: boolean }>> = {
  disable: {
    title: (email) => `Disable ${email}?`,
    text: 'The account is signed out everywhere and cannot sign in. A turn it is running is stopped; what it produced so far is kept. Its chats and usage stay, and it can be enabled again.',
    confirm: 'Disable account',
    busy: 'Disabling...',
    destructive: true,
  },
  enable: {
    title: (email) => `Enable ${email}?`,
    text: 'The account can sign in again with the password it had. Its chats are as it left them.',
    confirm: 'Enable account',
    busy: 'Enabling...',
    destructive: false,
  },
  reset: {
    title: (email) => `Reset the password of ${email}?`,
    text: 'A new password is made and shown to you once. The old one stops working and the account is signed out everywhere.',
    confirm: 'Reset password',
    busy: 'Resetting...',
    destructive: true,
  },
  revoke: {
    title: (email) => `Sign ${email} out everywhere?`,
    text: 'Every browser signed in to the account must sign in again. The password stays the same, and a turn that is already running finishes.',
    confirm: 'Sign out everywhere',
    busy: 'Signing out...',
    destructive: false,
  },
};

export const accountStatus = (user: Pick<UserAccount, 'disabledAt'>): 'Active' | 'Disabled' => (user.disabledAt === null ? 'Active' : 'Disabled');

/** What creating an account can be refused for, in words about the form. */
export function createFailureText(error: unknown, fallback: string): string {
  const code = errorCode(error);
  if (code === 'email_in_use') return 'An account with that e-mail address already exists.';
  if (code === 'invalid_input') return 'Enter a full e-mail address, such as name@example.com.';
  return fallback;
}

/** Accounts: who may sign in, what each has used, and the few things an administrator can do to a regular user. */
export function UsersScreen() {
  const users = useRefreshable<UsersView>((signal) => getUsers(signal), []);
  const [issued, setIssued] = useState<Issued | null>(null);

  return (
    <>
      <PageHeader
        description="People sign in with an account made here. There is no public registration. Administrator accounts are created and reset on the host, so nothing on this screen can remove an administrator or make one."
        title="Users"
      />
      {issued !== null && (
        <IssuedPassword
          issued={issued}
          onDismiss={() => {
            setIssued(null);
          }}
        />
      )}
      <CreateUser
        onCreated={(created) => {
          setIssued({ ...created, reason: 'created' });
          users.refresh();
        }}
      />
      <ResourceView name="The accounts" resource={users}>
        {(view) => <Accounts onChanged={users.refresh} onIssued={setIssued} view={view} />}
      </ResourceView>
    </>
  );
}

function IssuedPassword({ issued, onDismiss }: { issued: Issued; onDismiss: () => void }) {
  const [copied, setCopied] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    setCopied(false);
    heading.current?.focus();
  }, [issued]);

  const copy = (): void => {
    navigator.clipboard.writeText(issued.password).then(
      () => {
        setCopied(true);
      },
      () => undefined,
    );
  };

  return (
    <section aria-labelledby="issued-title" className="min-w-0 rounded-2xl border border-primary bg-paper p-4 sm:p-5">
      <h2 className="font-bold text-base text-heading outline-none" id="issued-title" ref={heading} tabIndex={-1}>
        {issued.reason === 'created' ? `Account created for ${issued.email}` : `New password for ${issued.email}`}
      </h2>
      <p className="mt-0.5 max-w-3xl text-muted-foreground text-sm">
        This password is shown once and is not stored in a readable form. Give it to its owner through a channel you trust; they can replace
        it from the account menu in the workspace.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <code className="min-w-0 break-all rounded-lg border bg-background px-3 py-2 font-mono text-foreground text-sm" data-slot="issued-password">
          {issued.password}
        </code>
        <Button onClick={copy} size="sm" variant="outline">
          {copied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
          {copied ? 'Copied' : 'Copy'}
        </Button>
        <Button onClick={onDismiss} size="sm" variant="ghost">
          I have passed it on
        </Button>
      </div>
      <p aria-live="polite" className="sr-only">
        {copied ? 'Password copied.' : ''}
      </p>
    </section>
  );
}

function CreateUser({ onCreated }: { onCreated: (created: { email: string; password: string }) => void }) {
  const report = useAdminFailure();
  const [email, setEmail] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (saving) return;
    const address = email.trim();
    if (!/^[^@\s]+@[^@\s]+$/.test(address)) {
      setError('Enter a full e-mail address, such as name@example.com.');
      return;
    }
    setSaving(true);
    setError(null);
    createUser(address).then(
      (created) => {
        setEmail('');
        setSaving(false);
        onCreated(created);
      },
      (failure: unknown) => {
        setError(createFailureText(failure, report(failure)));
        setSaving(false);
      },
    );
  };

  return (
    <Section description="Creates a regular user. The server makes the first password and shows it to you once." title="Create a user">
      <form className="flex flex-wrap items-end gap-3" noValidate onSubmit={submit}>
        <div className="grid min-w-0 flex-1 gap-1.5 sm:max-w-sm">
          <label className="font-semibold text-sm" htmlFor="new-user-email">
            E-mail address
          </label>
          <Input
            aria-describedby={error === null ? undefined : 'new-user-error'}
            aria-invalid={error !== null}
            autoCapitalize="none"
            autoComplete="off"
            disabled={saving}
            id="new-user-email"
            maxLength={200}
            onChange={(event) => {
              setEmail(event.target.value);
            }}
            spellCheck={false}
            type="email"
            value={email}
          />
        </div>
        <Button disabled={saving} type="submit">
          {saving ? 'Creating...' : 'Create user'}
        </Button>
      </form>
      {error !== null && (
        <div className="mt-2">
          <FieldNote error id="new-user-error">
            {error}
          </FieldNote>
        </div>
      )}
    </Section>
  );
}

interface AccountsProps {
  view: UsersView;
  onChanged: () => void;
  onIssued: (issued: Issued) => void;
}

function Accounts({ view, onChanged, onIssued }: AccountsProps) {
  const report = useAdminFailure();
  const [action, setAction] = useState<Action | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');

  const run = (): void => {
    if (action === null || pending) return;
    const { kind, user } = action;
    setPending(true);
    setError(null);
    const done = (message: string): void => {
      setNotice(message);
      setPending(false);
      setAction(null);
      onChanged();
    };
    const work: Promise<void> =
      kind === 'reset'
        ? resetUserPassword(user.id).then(({ password }) => {
            onIssued({ email: user.email, password, reason: 'reset' });
            done(`The password of ${user.email} was reset.`);
          })
        : kind === 'revoke'
          ? revokeUserSessions(user.id).then(({ revoked }) => {
              done(`${user.email} was signed out of ${formatCount(revoked)} session${revoked === 1 ? '' : 's'}.`);
            })
          : setUserEnabled(user.id, kind === 'enable').then(() => {
              done(`${user.email} was ${kind === 'enable' ? 'enabled' : 'disabled'}.`);
            });
    work.catch((failure: unknown) => {
      setError(report(failure));
      setPending(false);
    });
  };
  const ask = (kind: Action['kind'], user: UserAccount): void => {
    setError(null);
    setAction({ kind, user });
  };
  const spec = action === null ? null : ACTIONS[action.kind];

  return (
    <>
      <Section
        description="Usage is every turn the account has started. Charged is reservation accounting, the figure the spending limits use; it is not a provider bill."
        title="Accounts"
      >
        <p aria-live="polite" className={cn('text-foreground text-sm', notice === '' ? 'sr-only' : 'mb-2')} role="status">
          {notice}
        </p>
        <DataTable label="Accounts">
          <thead>
            <tr>
              <th className={TH} scope="col">
                E-mail address
              </th>
              <th className={TH} scope="col">
                Role
              </th>
              <th className={TH} scope="col">
                Status
              </th>
              <th className={TH} scope="col">
                Created
              </th>
              <th className={TH} scope="col">
                Last sign-in
              </th>
              <th className={cn(TH, NUM)} scope="col">
                Sessions
              </th>
              <th className={cn(TH, NUM)} scope="col">
                Chats
              </th>
              <th className={cn(TH, NUM)} scope="col">
                Turns
              </th>
              <th className={cn(TH, NUM)} scope="col">
                Charged
              </th>
              <th className={TH} scope="col">
                Actions
              </th>
            </tr>
          </thead>
          <tbody>
            {view.users.length === 0 && <EmptyRow columns={10}>No accounts yet.</EmptyRow>}
            {view.users.map((user) => {
              const disabled = user.disabledAt !== null;
              return (
                <tr key={user.id}>
                  <th className={cn(TD, 'max-w-64 truncate font-semibold text-heading')} scope="row" title={user.email}>
                    {user.email}
                  </th>
                  <td className={TD}>{user.role === 'admin' ? 'Administrator' : 'User'}</td>
                  <td className={TD}>
                    <Tag className={disabled ? 'text-muted-foreground' : ''}>{accountStatus(user)}</Tag>
                  </td>
                  <td className={TD}>{formatDateTime(user.createdAt)}</td>
                  <td className={TD}>{formatDateTime(user.lastSignInAt)}</td>
                  <td className={cn(TD, NUM)}>{formatCount(user.activeSessions)}</td>
                  <td className={cn(TD, NUM)}>{formatCount(user.chats)}</td>
                  <td className={cn(TD, NUM)}>{formatCount(user.turns)}</td>
                  <td className={cn(TD, NUM)}>{formatUsd(user.chargedMicroUsd)}</td>
                  <td className={TD}>
                    {user.role === 'admin' ? (
                      <span className="text-muted-foreground text-xs">Managed on the host</span>
                    ) : (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button size="sm" variant="outline">
                            <EllipsisIcon aria-hidden />
                            Manage
                            <span className="sr-only"> {user.email}</span>
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem
                            onSelect={() => {
                              ask(disabled ? 'enable' : 'disable', user);
                            }}
                          >
                            {disabled ? 'Enable account' : 'Disable account'}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onSelect={() => {
                              ask('reset', user);
                            }}
                          >
                            Reset password
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            disabled={user.activeSessions === 0}
                            onSelect={() => {
                              ask('revoke', user);
                            }}
                          >
                            Sign out everywhere
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </DataTable>
      </Section>
      {view.earlier.accounts > 0 && (
        <Section
          description="Until sign-in was required, each browser was given an account without an address. Those accounts and what they made are kept as records. Nobody can sign in to them, and their chats are not given to any other account."
          title="Before accounts"
        >
          <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2 lg:grid-cols-5">
            {(
              [
                ['Accounts', formatCount(view.earlier.accounts)],
                ['Chats kept', formatCount(view.earlier.chats)],
                ['Turns', formatCount(view.earlier.turns)],
                ['Charged', formatUsd(view.earlier.chargedMicroUsd)],
                ['Last turn', formatDateTime(view.earlier.lastTurnAt)],
              ] as const
            ).map(([term, value]) => (
              <div key={term}>
                <dt className="text-muted-foreground text-xs">{term}</dt>
                <dd className="font-semibold text-heading tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
        </Section>
      )}
      <AlertDialog
        onOpenChange={(open) => {
          if (!open && !pending) setAction(null);
        }}
        open={action !== null}
      >
        <AlertDialogContent>
          {action !== null && spec !== null && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>{spec.title(action.user.email)}</AlertDialogTitle>
                <AlertDialogDescription>{spec.text}</AlertDialogDescription>
              </AlertDialogHeader>
              {error !== null && (
                <p className="text-destructive text-sm" role="alert">
                  {error}
                </p>
              )}
              <AlertDialogFooter>
                <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
                <Button disabled={pending} onClick={run} variant={spec.destructive ? 'destructive' : 'default'}>
                  {pending ? spec.busy : spec.confirm}
                </Button>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
