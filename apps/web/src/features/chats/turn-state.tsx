import { CircleAlertIcon, CircleCheckIcon, CircleDotIcon, LoaderCircleIcon, MessageCircleQuestionIcon } from 'lucide-react';
import { cn } from '@/lib/utils';

/** What the open chat's turn is doing, as far as this browser knows. */
export type TurnState = 'idle' | 'starting' | 'running' | 'needs_answer' | 'failed';

const LABELS: Readonly<Record<TurnState, string>> = {
  idle: 'Done',
  starting: 'Waiting',
  running: 'Running',
  needs_answer: 'Needs answer',
  failed: 'Failed',
};

const TONES: Readonly<Record<TurnState, string>> = {
  idle: 'text-muted-foreground',
  starting: 'text-heading',
  running: 'text-heading',
  needs_answer: 'text-warning',
  failed: 'text-destructive',
};

function TurnStateIcon({ state }: { state: TurnState }) {
  const className = 'size-3.5 shrink-0';
  switch (state) {
    case 'idle':
      return <CircleCheckIcon aria-hidden className={className} />;
    case 'starting':
      return <CircleDotIcon aria-hidden className={className} />;
    case 'running':
      return <LoaderCircleIcon aria-hidden className={cn(className, 'motion-safe:animate-spin')} />;
    case 'needs_answer':
      return <MessageCircleQuestionIcon aria-hidden className={className} />;
    case 'failed':
      return <CircleAlertIcon aria-hidden className={className} />;
  }
}

/** A turn state as an icon and a word, never as colour alone. */
export function TurnStateLabel({ state, className }: { state: TurnState; className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-1 font-semibold text-xs', TONES[state], className)}>
      <TurnStateIcon state={state} />
      {LABELS[state]}
    </span>
  );
}

export const turnStateText = (state: TurnState): string => LABELS[state];
