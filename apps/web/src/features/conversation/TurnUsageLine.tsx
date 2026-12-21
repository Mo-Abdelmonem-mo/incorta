import { CircleAlertIcon, CircleSlashIcon } from 'lucide-react';
import { useId } from 'react';
import type { TurnUsage } from '@/api/types';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { formatCount, formatDuration, formatUsd } from '@/lib/format';

const ESTIMATE_NOTE = 'An estimate from the tokens the agent reported, at list prices. It is not a bill.';

const ENDINGS: Readonly<Partial<Record<TurnUsage['status'], string>>> = {
  cancelled: 'Stopped',
  failed: 'Failed',
  interrupted: 'Interrupted',
};

/** The parts of the line that are known, in reading order. A value that is missing has no part. */
export function usageParts(usage: TurnUsage): string[] {
  const parts: string[] = [];
  // Said first: the user chose another model than the one that answered.
  if (usage.requestedModelId !== null) parts.push(`Answered by ${usage.modelId} because ${usage.requestedModelId} could not be used`);
  if (usage.runtime !== null && usage.runtime.effort !== null) parts.push(`Effort ${usage.runtime.effort}`);
  if (usage.runtime !== null && usage.runtime.skills.length > 0 && usage.runtime.skillsOutcome === 'provisioned') {
    parts.push(`Skills ${usage.runtime.skills.map((skill) => `${skill.name} v${skill.version}`).join(', ')}`);
  }
  if (usage.activeMs !== null) parts.push(`Active ${formatDuration(usage.activeMs)}`);
  if (usage.firstOutputMs !== null) parts.push(`First output ${formatDuration(usage.firstOutputMs)}`);
  if (usage.inputTokens !== null || usage.outputTokens !== null) {
    const counts = [
      ...(usage.inputTokens === null ? [] : [`${formatCount(usage.inputTokens)} in`]),
      ...(usage.outputTokens === null ? [] : [`${formatCount(usage.outputTokens)} out`]),
    ];
    parts.push(`Tokens ${counts.join(', ')} (as reported)`);
  }
  return parts;
}

/**
 * What a finished turn took, under its answer. Shows only what was measured or reported:
 * nothing stands in for a missing value. The time excludes waiting for the user's answers.
 */
export function TurnUsageLine({ usage }: { usage: TurnUsage }) {
  const noteId = useId();
  if (usage.status === 'running' || usage.status === 'awaiting_answer') return null;
  const ending = ENDINGS[usage.status];
  const parts = usageParts(usage);
  const cost = usage.usageCostMicroUsd === null ? null : formatUsd(usage.usageCostMicroUsd);
  if (ending === undefined && parts.length === 0 && cost === null) return null;
  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-muted-foreground text-xs tabular-nums" data-slot="turn-usage">
      <span className="sr-only">This turn: </span>
      {ending !== undefined && (
        <span className="inline-flex items-center gap-1 font-semibold">
          {usage.status === 'cancelled' ? <CircleSlashIcon aria-hidden className="size-3.5" /> : <CircleAlertIcon aria-hidden className="size-3.5 text-destructive" />}
          {ending}
        </span>
      )}
      {parts.map((part) => (
        <span key={part}>{part}</span>
      ))}
      {cost !== null && (
        <>
          <Tooltip>
            <TooltipTrigger asChild>
              <button aria-describedby={noteId} className="rounded-sm underline decoration-dotted underline-offset-2" type="button">
                est. {cost}
              </button>
            </TooltipTrigger>
            <TooltipContent>{ESTIMATE_NOTE}</TooltipContent>
          </Tooltip>
          {/* Always in the page, so the explanation is read out without opening the tooltip. */}
          <span className="sr-only" id={noteId}>
            {ESTIMATE_NOTE}
          </span>
        </>
      )}
    </p>
  );
}
