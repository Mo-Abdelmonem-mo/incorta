import { type SyntheticEvent, useState } from 'react';
import { describeError } from '@/api/errors';
import type { Chat } from '@/api/types';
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
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';

interface RenameChatDialogProps {
  chat: Chat;
  onRename: (title: string) => Promise<void>;
  onClose: () => void;
}

export function RenameChatDialog({ chat, onRename, onClose }: RenameChatDialogProps) {
  const [title, setTitle] = useState(chat.title);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmed = title.trim();

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (trimmed === '' || saving) return;
    setSaving(true);
    setError(null);
    onRename(trimmed).then(onClose, (failure: unknown) => {
      setError(describeError(failure));
      setSaving(false);
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <form className="grid gap-4" onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>Rename chat</DialogTitle>
            <DialogDescription>The name is only shown in your chat list.</DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <label className="font-semibold text-sm" htmlFor="chat-title">
              Name
            </label>
            <Input
              aria-describedby={error === null ? undefined : 'chat-title-error'}
              aria-invalid={error !== null}
              autoFocus
              id="chat-title"
              maxLength={200}
              onChange={(event) => {
                setTitle(event.target.value);
              }}
              value={title}
            />
            {error !== null && (
              <p className="text-destructive text-sm" id="chat-title-error" role="alert">
                {error}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button onClick={onClose} type="button" variant="outline">
              Cancel
            </Button>
            <Button disabled={trimmed === '' || saving} type="submit">
              {saving ? 'Saving...' : 'Rename'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

interface DeleteChatDialogProps {
  chat: Chat;
  onDelete: () => Promise<void>;
  onClose: () => void;
}

export function DeleteChatDialog({ chat, onDelete, onClose }: DeleteChatDialogProps) {
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirm = (): void => {
    setDeleting(true);
    setError(null);
    onDelete().then(onClose, (failure: unknown) => {
      setError(describeError(failure));
      setDeleting(false);
    });
  };

  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete this chat?</AlertDialogTitle>
          <AlertDialogDescription className="wrap-anywhere">
            &ldquo;{chat.title}&rdquo;, its messages and its sandbox with every file in it will be removed. A running turn is
            stopped. This cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error !== null && (
          <p className="text-destructive text-sm" role="alert">
            {error}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
          <Button disabled={deleting} onClick={confirm} variant="destructive">
            {deleting ? 'Deleting...' : 'Delete chat'}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
