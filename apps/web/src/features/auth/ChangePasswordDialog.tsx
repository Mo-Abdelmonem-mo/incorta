import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { PasswordForm } from './PasswordForm';

interface ChangePasswordDialogProps {
  onClose: () => void;
}

/** Lets the signed-in account replace its own password. */
export function ChangePasswordDialog({ onClose }: ChangePasswordDialogProps) {
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogContent>
        {done ? (
          <div className="grid gap-4">
            <DialogHeader>
              <DialogTitle>Password changed</DialogTitle>
              <DialogDescription role="status">
                Your new password is in use. Every other browser signed in to this account was signed out.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button onClick={onClose}>Done</Button>
            </DialogFooter>
          </div>
        ) : (
          <PasswordForm
            currentLabel="Current password"
            onChanged={() => {
              setDone(true);
            }}
            onSavingChange={setSaving}
            secondary={{ label: 'Cancel', onClick: onClose }}
          >
            <DialogHeader>
              <DialogTitle>Change password</DialogTitle>
              <DialogDescription>Other browsers signed in to this account are signed out. This one stays signed in.</DialogDescription>
            </DialogHeader>
          </PasswordForm>
        )}
      </DialogContent>
    </Dialog>
  );
}
