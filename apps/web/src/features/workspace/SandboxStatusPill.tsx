import { CircleAlertIcon, CircleCheckIcon, CircleDashedIcon, CircleHelpIcon, LoaderCircleIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import type { SandboxStatus } from '@/api/types';
import { cn } from '@/lib/utils';
import type { SandboxState } from './use-sandbox';

type PillState = SandboxStatus | 'checking' | 'unavailable' | 'expired';

const PILLS: Readonly<Record<PillState, { label: string; tone: string; icon: ReactNode }>> = {
  checking: { label: 'Checking sandbox', tone: 'text-muted-foreground', icon: <CircleDashedIcon aria-hidden /> },
  unavailable: { label: 'Sandbox status unavailable', tone: 'text-muted-foreground', icon: <CircleHelpIcon aria-hidden /> },
  expired: { label: 'Sandbox expired', tone: 'text-muted-foreground', icon: <CircleDashedIcon aria-hidden /> },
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
  if (sandbox.view !== null) return sandbox.view.status === 'none' && hasHistory ? 'expired' : sandbox.view.status;
  return sandbox.error === undefined ? 'checking' : 'unavailable';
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
