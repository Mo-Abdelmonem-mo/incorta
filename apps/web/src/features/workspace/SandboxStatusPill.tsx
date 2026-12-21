import { CircleAlertIcon, CircleCheckIcon, CircleDashedIcon, CircleHelpIcon, CirclePauseIcon, LoaderCircleIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import type { SandboxStatus, SandboxView } from '@/api/types';
import { formatDateTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { SandboxState } from './use-sandbox';

type PillState = SandboxStatus | 'checking' | 'unavailable' | 'expired' | 'stopped' | 'saving';

const PILLS: Readonly<Record<PillState, { label: string; tone: string; icon: ReactNode }>> = {
  checking: { label: 'Checking sandbox', tone: 'text-muted-foreground', icon: <CircleDashedIcon aria-hidden /> },
  unavailable: { label: 'Sandbox status unavailable', tone: 'text-muted-foreground', icon: <CircleHelpIcon aria-hidden /> },
  expired: { label: 'Sandbox expired', tone: 'text-muted-foreground', icon: <CircleDashedIcon aria-hidden /> },
  stopped: { label: 'Sandbox stopped, files saved', tone: 'text-muted-foreground', icon: <CirclePauseIcon aria-hidden /> },
  saving: { label: 'Saving files\u2026', tone: 'text-heading', icon: <LoaderCircleIcon aria-hidden className="motion-safe:animate-spin" /> },
  none: { label: 'No sandbox yet', tone: 'text-muted-foreground', icon: <CircleDashedIcon aria-hidden /> },
  starting: {
    label: 'Sandbox starting',
    tone: 'text-heading',
    icon: <LoaderCircleIcon aria-hidden className="motion-safe:animate-spin" />,
  },
  ready: { label: 'Sandbox ready', tone: 'text-success', icon: <CircleCheckIcon aria-hidden /> },
  error: { label: 'Sandbox error', tone: 'text-destructive', icon: <CircleAlertIcon aria-hidden /> },
};

export function sandboxPillState(sandbox: Pick<SandboxState, 'view' | 'error'>, hasHistory = false): PillState {
  // A server that reports no lifecycle is read as before.
  const lifecycle = sandbox.view?.lifecycle;
  if (lifecycle?.state === 'saving') return 'saving';
  // Stopped with its files saved is not expired: the files come back.
  if (lifecycle?.state === 'stopped' && sandbox.view?.status === 'none') return 'stopped';
  if (sandbox.view !== null) return sandbox.view.status === 'none' && hasHistory ? 'expired' : sandbox.view.status;
  return sandbox.error === undefined ? 'checking' : 'unavailable';
}

/** Shown when a stopped chat's saved files could not be put back. The chat stays as it is until its owner decides. */
export const SAVED_FILES_UNUSABLE = 'The saved files of this chat could not be restored, so no turn was started.';

/** True when the chat is stopped and its saved files failed to restore: only then is starting empty offered. */
export const savedFilesUnusable = (view: Pick<SandboxView, 'lifecycle'> | null): boolean =>
  view?.lifecycle?.state === 'stopped' && view.lifecycle.error !== null;

/** What the pill is too short to say about a stopped or saving sandbox. Null when there is nothing to add. */
export function sandboxLifecycleNote(view: Pick<SandboxView, 'status' | 'lifecycle'> | null): string | null {
  const lifecycle = view?.lifecycle;
  if (lifecycle === undefined) return null;
  if (lifecycle.error !== null) {
    return lifecycle.state === 'stopped' ? SAVED_FILES_UNUSABLE : 'The last save did not complete; the sandbox was kept.';
  }
  if (lifecycle.state === 'saving') return 'Saving files\u2026';
  if (lifecycle.state === 'stopped' && view?.status === 'none') {
    return `Stopped to save resources. Files were saved${lifecycle.savedAt === null ? '' : ` ${formatDateTime(lifecycle.savedAt)}`} and come back with your next message.`;
  }
  return null;
}

/** The sandbox state as an icon and words. Changes are announced to screen readers. */
export function SandboxStatusPill({
  sandbox,
  hasHistory = false,
  className,
}: {
  sandbox: Pick<SandboxState, 'view' | 'error'>;
  /** The chat already ran a turn, so a missing sandbox is an expired one. */
  hasHistory?: boolean;
  className?: string;
}) {
  const pill = PILLS[sandboxPillState(sandbox, hasHistory)];
  return (
    <span
      aria-live="polite"
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 rounded-full border bg-paper px-2.5 py-1 font-semibold text-xs [&_svg]:size-3.5',
        pill.tone,
        className,
      )}
      role="status"
    >
      {pill.icon}
      {pill.label}
    </span>
  );
}
