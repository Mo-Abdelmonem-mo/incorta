import { CircleAlertIcon, CircleSlashIcon } from 'lucide-react';
import { useId } from 'react';
import type { AgentOption, TurnUsage } from '@/api/types';
import { attemptReasonText, describeChatAgent, pairInWords } from '@/features/chats/agents';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { formatCount, formatDuration, formatUsd } from '@/lib/format';

export const ESTIMATE_NOTE = 'An estimate from the tokens the agent reported, at list prices. It is not a bill.';

const ENDINGS: Readonly<Partial<Record<TurnUsage['status'], string>>> = {
  cancelled: 'Stopped',
  failed: 'Failed',
  interrupted: 'Interrupted',
};

/**
 * Who answered, when it was not who the chat names: "Answered by Codex with GPT-5.6 Sol because
 * Claude Code with Claude Sonnet 5.5 could not be used (provider answered with an outage)".
 * Undefined when the turn ran on what was asked for.
 */
export function answeredBy(usage: TurnUsage, agents?: ReadonlyArray<AgentOption>): string | undefined {
  const requestedAgentId = usage.requestedAgentId ?? null;
  if (usage.requestedModelId === null && requestedAgentId === null) return undefined;
  const requested = { agentId: requestedAgentId ?? usage.agentId, modelId: usage.requestedModelId ?? usage.modelId };
  // The first thing recorded against what was asked for. An older record names no agent: it had only one.
  const passedOver = usage.runtime?.attempts.find(
    (attempt) => attempt.result !== 'used' && attempt.modelId === requested.modelId && (attempt.agentId ?? requested.agentId) === requested.agentId,
  );
  const reason = attemptReasonText(passedOver?.reason ?? null);
  return `Answered by ${pairInWords(usage, agents)} because ${pairInWords(requested, agents)} could not be used${reason === '' ? '' : ` (${reason})`}`;
}

/** Whether the turns were answered by more than one agent or model, so that each usage line should say which. */
export function answeredByMany(usage: ReadonlyArray<Pick<TurnUsage, 'agentId' | 'modelId'>>): boolean {
  return new Set(usage.map((turn) => `${turn.agentId}/${turn.modelId}`)).size > 1;
}

/**
 * The skills of a turn: which were written into its sandbox, and which of those a tool call
 * was seen reading or running. Not seeing one is not proof that the agent ignored it.
 */
export function skillsPart(runtime: NonNullable<TurnUsage['runtime']>): string | undefined {
  if (runtime.skills.length === 0 || runtime.skillsOutcome !== 'provisioned') return undefined;
  const provisioned = `Skills provisioned: ${runtime.skills.map((skill) => `${skill.name} v${skill.version}`).join(', ')}`;
  // An older turn recorded no tool calls against its skills, so nothing is said about their use.
  if (runtime.skillsUsed === undefined) return provisioned;
  return `${provisioned} \u00b7 ${runtime.skillsUsed.length === 0 ? 'not seen in use' : `used: ${runtime.skillsUsed.join(', ')}`}`;
}

/**
 * The parts of the line that are known, in reading order. A value that is missing has no part.
 * `named`: the chat has been answered by more than one agent or model, so each line says which.
 */
export function usageParts(usage: TurnUsage, agents?: ReadonlyArray<AgentOption>, named = false): string[] {
  const parts: string[] = [];
  // Said first: another agent or model answered than the one the chat names.
  const answered = answeredBy(usage, agents);
  if (answered !== undefined) parts.push(answered);
  else if (named) {
    const { agent, model } = describeChatAgent(usage, agents);
    parts.push(`${agent} \u00b7 ${model}`);
  }
  if (usage.runtime !== null && usage.runtime.effort !== null) parts.push(`Effort ${usage.runtime.effort}`);
  const skills = usage.runtime === null ? undefined : skillsPart(usage.runtime);
  if (skills !== undefined) parts.push(skills);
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
export function TurnUsageLine({ usage, agents, named = false }: { usage: TurnUsage; agents?: ReadonlyArray<AgentOption> | undefined; named?: boolean }) {
  const noteId = useId();
  if (usage.status === 'running' || usage.status === 'awaiting_answer') return null;
  const ending = ENDINGS[usage.status];
  const parts = usageParts(usage, agents, named);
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
