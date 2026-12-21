import { ChevronsUpDownIcon, KeyRoundIcon, LogOutIcon } from 'lucide-react';
import { useState } from 'react';
import type { Principal } from '@/api/client';
import { describeError } from '@/api/errors';
import { signOut } from '@/api/session';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { ChangePasswordDialog } from './ChangePasswordDialog';

interface AccountMenuProps {
  principal: Principal;
  onSignedOut: () => void;
}

/** Who is signed in, with the two things an account can do for itself: change its password and sign out. */
export function AccountMenu({ principal, onSignedOut }: AccountMenuProps) {
  const [changing, setChanging] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const leave = (): void => {
    setLeaving(true);
    setError(null);
    signOut().then(onSignedOut, (failure: unknown) => {
      setError(describeError(failure));
      setLeaving(false);
    });
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button className="h-auto w-full justify-between gap-2 py-2 text-left" disabled={leaving} variant="ghost">
            <span className="min-w-0 flex-1">
              <span className="block truncate font-semibold text-heading text-sm">
                <span className="sr-only">Account: </span>
                {principal.email}
              </span>
              <span className="block text-muted-foreground text-xs">
                {leaving ? 'Signing out...' : principal.role === 'admin' ? 'Administrator' : 'Signed in'}
              </span>
            </span>
            <ChevronsUpDownIcon aria-hidden className="shrink-0 text-muted-foreground" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-56">
          <DropdownMenuItem
            onSelect={() => {
              setChanging(true);
            }}
          >
            <KeyRoundIcon aria-hidden />
            Change password
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={leave}>
            <LogOutIcon aria-hidden />
            Sign out
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {error !== null && (
        <p className="px-2 pt-1 text-destructive text-xs" role="alert">
          Signing out failed. {error}
        </p>
      )}
      {changing && (
        <ChangePasswordDialog
          onClose={() => {
            setChanging(false);
          }}
        />
      )}
    </>
  );
}
