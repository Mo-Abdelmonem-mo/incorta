import { CheckIcon, CopyIcon, EllipsisIcon } from 'lucide-react';
import { type SyntheticEvent, useEffect, useId, useRef, useState } from 'react';
import {
  createUser,
  getUsers,
  resetUserPassword,
  revokeUserSessions,
  setUserEnabled,
  setUserSpendLimit,
  type UserAccount,
  type UsersView,
} from '@/api/admin';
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
import { useFocusInvalid } from '@/lib/focus-invalid';
import { formatCount, formatDateTime, formatUsd, parseUsd, usdInputValue } from '@/lib/format';
import { cn } from '@/lib/utils';
import { DataTable, EmptyRow, FieldNote, NUM, PageHeader, PickField, ResourceView, Section, Tag, TD, TH, useAdminFailure, useRefreshable } from './parts';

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
    text: 'A new password is made and shown to you once, and its owner must replace it when they sign in. The old one stops working, the account is signed out everywhere and a turn it is running is stopped.',
    confirm: 'Reset password',
    busy: 'Resetting...',
    destructive: true,
  },
  revoke: {
    title: (email) => `Sign ${email} out everywhere?`,
    text: 'Every browser signed in to the account must sign in again. The password stays the same, and a turn that is already running is stopped.',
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

/** What a limit on an account is, and what it is not. Shown wherever one is set. */
export const SPEND_LIMIT_MEANING =
  'An account\u2019s limit is this application\u2019s own accounting, not a cap at the provider. A fixed amount is reserved before each attempt, and once the account\u2019s charged total plus one more reservation would pass its limit, the application stops starting turns for that account. Turns that are already running finish. Only the provider caps real charges.';

const AMOUNT_HELP = 'Enter an amount in US dollars, such as 25 or 0.5.';

export interface SpendLimitForm {
  userId: string;
  amount: string;
}
export type SpendLimitProblems = Partial<Record<'account' | 'amount', string>>;

/** Reads the form. Returns the limit to save, or what is wrong with each field. An empty amount is never read as "no limit". */
export function readSpendLimitForm(form: SpendLimitForm): { limitMicroUsd: number; problems?: undefined } | { limitMicroUsd?: undefined; problems: SpendLimitProblems } {
  const problems: SpendLimitProblems = {};
  if (form.userId === '') problems.account = 'Choose an account.';
  const parsed = parseUsd(form.amount);
  if (parsed === undefined) problems.amount = form.amount.trim() === '' ? `${AMOUNT_HELP} To take the limit away, use Remove limit.` : AMOUNT_HELP;
  return parsed === undefined || problems.account !== undefined ? { problems } : { limitMicroUsd: parsed };
}

/** What a refused change of a limit is, in words about the form. */
export function spendLimitFailureText(error: unknown, fallback: string): string {
  const code = errorCode(error);
  if (code === 'invalid_input') return `Nothing was saved. ${AMOUNT_HELP}`;
  if (code === 'user_not_found') return 'Nothing was saved: that account no longer exists. Reload the page.';
  return `Nothing was saved. ${fallback}`;
}

export const spendLimitNotice = (email: string, limitMicroUsd: number | null): string =>
  limitMicroUsd === null
    ? `${email} has no spending limit of its own now. The provider limits still apply.`
    : `The spending limit of ${email} is ${formatUsd(limitMicroUsd)}. It applies to turns that start from now on.`;

export const spendLimitText = (limitMicroUsd: number | null): string => (limitMicroUsd === null ? 'None' : formatUsd(limitMicroUsd));

/** What stands under the amount: where the chosen account is now, and how the limit counts. */
export function spendLimitNote(user: Pick<UserAccount, 'chargedMicroUsd' | 'spendLimitMicroUsd'> | undefined): string {
  const rules =
    'Counted over all time, so the total never goes down: an account at its limit goes on only when the limit is raised or removed. 0 lets the account start no turns. A limit above the provider spending limits changes nothing, because those are checked for every turn.';
  if (user === undefined) return rules;
  return `Charged so far: ${formatUsd(user.chargedMicroUsd)}. Limit now: ${spendLimitText(user.spendLimitMicroUsd).toLowerCase()}. ${rules}`;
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
        {(view) => (
          <>
            <Accounts onChanged={users.refresh} onIssued={setIssued} view={view} />
            <AccountLimit onChanged={users.refresh} users={view.users} />
          </>
        )}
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
        This password is shown once and is not stored in a readable form. Give it to its owner through a channel you trust; they must
        replace it when they sign in, before they can do anything else.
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
        description="Usage is every turn the account has started. Charged is reservation accounting, the figure the spending limits use; it is not a provider bill. Limit is what the account alone may reach of that figure, set under Spending limit per account."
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
              <th className={cn(TH, NUM)} scope="col">
                Limit
              </th>
              <th className={TH} scope="col">
                Actions
              </th>
            </tr>
          </thead>
          <tbody>
            {view.users.length === 0 && <EmptyRow columns={11}>No accounts yet.</EmptyRow>}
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
                  <td className={cn(TD, NUM)}>{spendLimitText(user.spendLimitMicroUsd)}</td>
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

interface SpendLimitInputProps {
  value: string;
  note: string;
  error: string | undefined;
  disabled: boolean;
  onChange: (value: string) => void;
}

/** The amount of an account's limit, with what is wrong with it and how it counts tied to the field. */
export function SpendLimitInput({ value, note, error, disabled, onChange }: SpendLimitInputProps) {
  const id = useId();
  return (
    <div className="grid min-w-0 content-start gap-1.5">
      <label className="font-semibold text-sm" htmlFor={id}>
        Spending limit (USD)
      </label>
      <Input
        aria-describedby={error === undefined ? `${id}-note` : `${id}-error ${id}-note`}
        aria-invalid={error !== undefined}
        autoComplete="off"
        className="bg-paper tabular-nums"
        disabled={disabled}
        id={id}
        inputMode="decimal"
        onChange={(event) => {
          onChange(event.target.value);
        }}
        value={value}
      />
      {error !== undefined && (
        <FieldNote error id={`${id}-error`}>
          {error}
        </FieldNote>
      )}
      <FieldNote id={`${id}-note`}>{note}</FieldNote>
    </div>
  );
}

/** Sets or removes the limit of one account, administrators included: their turns are counted like anyone's. */
export function AccountLimit({ users, onChanged }: { users: ReadonlyArray<UserAccount>; onChanged: () => void }) {
  const report = useAdminFailure();
  const [form, setForm] = useState<SpendLimitForm>({ userId: '', amount: '' });
  const [problems, setProblems] = useState<SpendLimitProblems>({});
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const { formRef, focusInvalid } = useFocusInvalid();
  const chosen = users.find((user) => user.id === form.userId);

  const save = (user: UserAccount, limitMicroUsd: number | null): void => {
    setSaving(true);
    setMessage(null);
    setUserSpendLimit(user.id, limitMicroUsd).then(
      () => {
        setForm({ userId: user.id, amount: limitMicroUsd === null ? '' : usdInputValue(limitMicroUsd) });
        setMessage({ text: spendLimitNotice(user.email, limitMicroUsd), error: false });
        setSaving(false);
        onChanged();
      },
      (failure: unknown) => {
        setMessage({ text: spendLimitFailureText(failure, report(failure)), error: true });
        setSaving(false);
      },
    );
  };

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (saving) return;
    const read = readSpendLimitForm(form);
    setProblems(read.problems ?? {});
    if (read.limitMicroUsd === undefined || chosen === undefined) {
      setMessage({ text: 'Nothing was saved. Check the marked fields.', error: true });
      focusInvalid();
      return;
    }
    save(chosen, read.limitMicroUsd);
  };

  return (
    <Section description={SPEND_LIMIT_MEANING} title="Spending limit per account">
      <form className="grid gap-4" noValidate onSubmit={submit} ref={formRef}>
        <div className="grid gap-4 md:grid-cols-2">
          <PickField
            className="content-start"
            disabled={saving}
            error={problems.account}
            label="Account"
            onChange={(userId) => {
              const limit = users.find((user) => user.id === userId)?.spendLimitMicroUsd ?? null;
              setForm({ userId, amount: limit === null ? '' : usdInputValue(limit) });
              setProblems({});
              setMessage(null);
            }}
            options={users.map((user) => ({ value: user.id, label: user.role === 'admin' ? `${user.email} (administrator)` : user.email }))}
            placeholder="Choose an account"
            value={form.userId}
          />
          <SpendLimitInput
            disabled={saving}
            error={problems.amount}
            note={spendLimitNote(chosen)}
            onChange={(amount) => {
              setForm((current) => ({ ...current, amount }));
              setProblems(({ account }) => (account === undefined ? {} : { account }));
            }}
            value={form.amount}
          />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button disabled={saving} type="submit">
            {saving ? 'Saving...' : 'Save limit'}
          </Button>
          <Button
            disabled={saving || chosen === undefined || chosen.spendLimitMicroUsd === null}
            onClick={() => {
              if (chosen === undefined) return;
              setProblems({});
              save(chosen, null);
            }}
            type="button"
            variant="outline"
          >
            Remove limit
          </Button>
          <p aria-live="polite" className={cn('text-sm', message?.error === true ? 'text-destructive' : 'text-muted-foreground')}>
            {message?.text}
          </p>
        </div>
      </form>
    </Section>
  );
}
