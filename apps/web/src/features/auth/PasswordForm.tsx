import { type ReactNode, type SyntheticEvent, useEffect, useRef, useState } from 'react';
import { describeError, errorCode } from '@/api/errors';
import { changePassword, MIN_PASSWORD_LENGTH } from '@/api/session';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { focusFirstInvalid } from '@/lib/focus-invalid';

type Field = 'current' | 'next' | 'repeat';

const ERROR_ID = 'password-error';

interface PasswordFormProps {
  /** The heading and what the form is for. */
  children: ReactNode;
  /** What the password being replaced is called. */
  currentLabel: string;
  /** The other way out of the form, beside changing the password. */
  secondary: { label: string; onClick: () => void };
  onChanged: () => void;
  onSavingChange?: (saving: boolean) => void;
}

/** Replaces the signed-in account's own password. */
export function PasswordForm({ children, currentLabel, secondary, onChanged, onSavingChange }: PasswordFormProps) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const [saving, setSaving] = useState(false);
  /** What went wrong, and the field it is about when it is about one. */
  const [error, setError] = useState<{ text: string; field: Field | null } | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);

  useEffect(() => {
    onSavingChange?.(saving);
  }, [onSavingChange, saving]);
  // After a refusal, focus goes to the field concerned (enabled again once saving ends).
  useEffect(() => {
    if (error !== null && !saving) focusFirstInvalid(formRef.current);
  }, [error, saving]);

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (saving) return;
    const problem: { text: string; field: Field } | null =
      current === ''
        ? { text: 'Enter your current password.', field: 'current' }
        : next.length < MIN_PASSWORD_LENGTH
          ? { text: `The new password needs at least ${MIN_PASSWORD_LENGTH} characters.`, field: 'next' }
          : next !== repeat
            ? { text: 'The two new passwords differ.', field: 'repeat' }
            : next === current
              ? { text: 'The new password must differ from the current one.', field: 'next' }
              : null;
    if (problem !== null) {
      setError(problem);
      return;
    }
    setSaving(true);
    setError(null);
    changePassword(current, next).then(
      () => {
        setSaving(false);
        onChanged();
      },
      (failure: unknown) => {
        const code = errorCode(failure);
        setError(
          code === 'password_not_right'
            ? { text: 'The current password is not right.', field: 'current' }
            : { text: code === 'rate_limited' ? 'Too many attempts. Try again later.' : describeError(failure), field: null },
        );
        setSaving(false);
      },
    );
  };
  /** The attributes that tie the error to `field`, when it is about that field. */
  const marks = (field: Field, describedBy?: string): { 'aria-invalid': boolean; 'aria-describedby': string | undefined } => {
    const invalid = error?.field === field;
    return { 'aria-invalid': invalid, 'aria-describedby': [invalid ? ERROR_ID : '', describedBy ?? ''].filter((id) => id !== '').join(' ') || undefined };
  };

  return (
    <form className="grid gap-4" noValidate onSubmit={submit} ref={formRef}>
      {children}
      <div className="grid gap-1.5">
        <label className="font-semibold text-sm" htmlFor="password-current">
          {currentLabel}
        </label>
        <Input
          {...marks('current')}
          autoComplete="current-password"
          autoFocus
          disabled={saving}
          id="password-current"
          maxLength={1000}
          onChange={(event) => {
            setCurrent(event.target.value);
          }}
          type="password"
          value={current}
        />
      </div>
      <div className="grid gap-1.5">
        <label className="font-semibold text-sm" htmlFor="password-new">
          New password
        </label>
        <Input
          {...marks('next', 'password-new-note')}
          autoComplete="new-password"
          disabled={saving}
          id="password-new"
          maxLength={1000}
          onChange={(event) => {
            setNext(event.target.value);
          }}
          type="password"
          value={next}
        />
        <p className="text-muted-foreground text-xs" id="password-new-note">
          At least {MIN_PASSWORD_LENGTH} characters.
        </p>
      </div>
      <div className="grid gap-1.5">
        <label className="font-semibold text-sm" htmlFor="password-repeat">
          Repeat the new password
        </label>
        <Input
          {...marks('repeat')}
          autoComplete="new-password"
          disabled={saving}
          id="password-repeat"
          maxLength={1000}
          onChange={(event) => {
            setRepeat(event.target.value);
          }}
          type="password"
          value={repeat}
        />
      </div>
      {error !== null && (
        <p className="text-destructive text-sm" id={ERROR_ID} role="alert">
          {error.text}
        </p>
      )}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button disabled={saving} onClick={secondary.onClick} type="button" variant="outline">
          {secondary.label}
        </Button>
        <Button disabled={saving} type="submit">
          {saving ? 'Saving...' : 'Change password'}
        </Button>
      </div>
    </form>
  );
}
