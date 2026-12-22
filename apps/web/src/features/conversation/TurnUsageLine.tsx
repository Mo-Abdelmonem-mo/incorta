import { ChartNoAxesColumnIcon, CircleAlertIcon, CircleSlashIcon } from 'lucide-react';
import { type PointerEvent, useEffect, useId, useRef, useState } from 'react';
import type { AgentOption, TurnUsage } from '@/api/types';
import { attemptReasonText, describeChatAgent, pairInWords } from '@/features/chats/agents';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { formatCompact, formatCount, formatDurationShort, formatUsd } from '@/lib/format';
import { cn } from '@/lib/utils';

export const ESTIMATE_NOTE = 'An estimate from the tokens the agent reported, at list prices. It is not a bill.';

/** Stands where a value was not reported. Never a zero. */
const UNKNOWN = 'unknown';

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

/** The four counts of a reply. They do not overlap: input leaves out what was read from or written to the cache. */
const tokenCounts = (usage: TurnUsage) => [usage.inputTokens, usage.cacheReadTokens, usage.cacheWriteTokens, usage.outputTokens] as const;

const known = (count: number | null): string => (count === null ? UNKNOWN : formatCount(count));

/** Every token of the reply: "48.2k tokens". When one of the counts is missing the sum is only a lower bound, and says so. */
export function tokensSummary(usage: TurnUsage): string {
  const counts = tokenCounts(usage);
  const reported = counts.filter((count) => count !== null);
  if (reported.length === 0) return 'tokens unknown';
  const total = reported.reduce((sum, count) => sum + count, 0);
  return `${reported.length < counts.length ? 'at least ' : ''}${formatCompact(total)} ${total === 1 ? 'token' : 'tokens'}`;
}

/** "Worked for 1m 12s", or how it ended and after how long. The time leaves out waiting for the user's answers. */
export function workedText(usage: TurnUsage): string {
  const ending = ENDINGS[usage.status];
  if (usage.activeMs === null) return ending ?? `Working time ${UNKNOWN}`;
  return `${ending === undefined ? 'Worked for' : `${ending} after`} ${formatDurationShort(usage.activeMs)}`;
}

/** Who answered, where the reader needs to be told: another pair than the chat names, or one of several. */
function whoAnswered(usage: TurnUsage, agents: ReadonlyArray<AgentOption> | undefined, named: boolean): string | undefined {
  const answered = answeredBy(usage, agents);
  if (answered !== undefined || !named) return answered;
  const { agent, model } = describeChatAgent(usage, agents);
  return `${agent} \u00b7 ${model}`;
}

/** What else was recorded about the reply. Something that was not recorded has no entry. */
function details(usage: TurnUsage): string[] {
  const skills = usage.runtime === null ? undefined : skillsPart(usage.runtime);
  return [
    ...(usage.runtime === null || usage.runtime.effort === null ? [] : [`Effort ${usage.runtime.effort}`]),
    ...(skills === undefined ? [] : [skills]),
    ...(usage.firstOutputMs === null ? [] : [`First output after ${formatDurationShort(usage.firstOutputMs)}`]),
    ...(usage.waitingMs > 0 ? [`Waited ${formatDurationShort(usage.waitingMs)} for your answer, not counted as work`] : []),
  ];
}

/**
 * Everything the line and its card show, as text: the button's description for a screen reader.
 * `named`: the chat has been answered by more than one agent or model.
 */
export function usageParts(usage: TurnUsage, agents?: ReadonlyArray<AgentOption>, named = false): string[] {
  const who = whoAnswered(usage, agents, named);
  const [input, cacheRead, cacheWrite, output] = tokenCounts(usage).map(known);
  return [
    ...(who === undefined ? [] : [who]),
    ...details(usage),
    workedText(usage),
    tokenCounts(usage).every((count) => count === null)
      ? 'Tokens not reported'
      : `Tokens as reported: input ${input}, cache read ${cacheRead}, cache write ${cacheWrite}, output ${output}`,
  ];
}

/**
 * What a finished turn took, under its answer: how long the agent worked, and one button with
 * the tokens and the estimated cost that opens the breakdown.
 */
export function TurnUsageLine({ usage, agents, named = false }: { usage: TurnUsage; agents?: ReadonlyArray<AgentOption> | undefined; named?: boolean }) {
  if (usage.status === 'running' || usage.status === 'awaiting_answer') return null;
  const who = whoAnswered(usage, agents, named);
  const ended = ENDINGS[usage.status] !== undefined;
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 text-muted-foreground text-xs tabular-nums" data-slot="turn-usage">
      {who !== undefined && <p className="w-full wrap-anywhere">{who}</p>}
      <p className={cn('inline-flex items-center gap-1', ended && 'font-semibold')}>
        {usage.status === 'cancelled' && <CircleSlashIcon aria-hidden className="size-3.5" />}
        {ended && usage.status !== 'cancelled' && <CircleAlertIcon aria-hidden className="size-3.5 text-destructive" />}
        {workedText(usage)}
      </p>
      <UsageBreakdown agents={agents} named={named} usage={usage} />
    </div>
  );
}

/** Long enough to move the pointer from the button onto the card. */
const HOVER_GRACE_MS = 150;

/**
 * Opens on hover, on keyboard focus and on a click or tap. Opened by a click it stays until the
 * next click, Escape or a click elsewhere; otherwise it closes when the pointer or the focus
 * leaves. Focus stays on the button: the card holds nothing to operate.
 */
function UsageBreakdown({ usage, agents, named }: { usage: TurnUsage; agents: ReadonlyArray<AgentOption> | undefined; named: boolean }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const pinned = useRef(false);
  const leaving = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => () => {
      clearTimeout(leaving.current);
    },
    [],
  );
  const show = (next: boolean): void => {
    clearTimeout(leaving.current);
    if (!next) pinned.current = false;
    setOpen(next);
  };
  const hover = {
    onPointerEnter: (event: PointerEvent) => {
      if (event.pointerType !== 'touch') show(true);
    },
    onPointerLeave: (event: PointerEvent) => {
      if (event.pointerType === 'touch' || pinned.current) return;
      leaving.current = setTimeout(() => {
        show(false);
      }, HOVER_GRACE_MS);
    },
  };
  const cost = usage.usageCostMicroUsd;
  const lines = details(usage);
  return (
    <Popover onOpenChange={show} open={open}>
      <PopoverTrigger
        {...hover}
        aria-describedby={`${id}-description`}
        className="ml-auto inline-flex min-h-6 items-center gap-1.5 rounded-md px-1.5 text-left hover:bg-accent hover:text-accent-foreground pointer-coarse:min-h-11"
        onBlur={(event) => {
          // A click inside the card takes the focus there; the card stays.
          if (event.relatedTarget?.closest('[data-slot="popover-content"]') == null) show(false);
        }}
        onClick={(event) => {
          // Replaces the popover's own toggle, which would close a card that hover or focus has just opened.
          event.preventDefault();
          const pin = !pinned.current;
          show(pin);
          pinned.current = pin;
        }}
        onFocus={(event) => {
          if (event.currentTarget.matches(':focus-visible')) show(true);
        }}
      >
        <ChartNoAxesColumnIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="sr-only">Usage for this reply:</span>
        <span>
          {tokensSummary(usage)} {'\u00b7'} {cost === null ? 'cost unknown' : `est. ${formatUsd(cost)}`}
        </span>
      </PopoverTrigger>
      <span hidden id={`${id}-description`}>
        {[...usageParts(usage, agents, named), ESTIMATE_NOTE].join('. ')}
      </span>
      <PopoverContent
        {...hover}
        align="end"
        aria-labelledby={`${id}-title`}
        className="w-96 max-w-[calc(100vw-1rem)] p-3 text-xs tabular-nums"
        collisionPadding={8}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
        }}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
        }}
      >
        <p className="font-semibold text-heading" id={`${id}-title`}>
          Usage for this reply
        </p>
        <table className="mt-2 w-full">
          <thead className="text-muted-foreground uppercase">
            <tr className="border-b text-right align-bottom [&>th]:pb-1 [&>th]:pl-2 [&>th]:font-semibold">
              <th className="pl-0! text-left" scope="col">
                Model
              </th>
              <th scope="col">In</th>
              <th scope="col">Cache R/W</th>
              <th scope="col">Out</th>
              <th scope="col">$</th>
            </tr>
          </thead>
          <tbody>
            <tr className="text-right align-top [&>td]:pt-1.5 [&>td]:pl-2">
              <th className="pt-1.5 text-left font-normal" scope="row">
                {describeChatAgent(usage, agents).model}
              </th>
              <td>{known(usage.inputTokens)}</td>
              <td>
                {known(usage.cacheReadTokens)} / {known(usage.cacheWriteTokens)}
              </td>
              <td>{known(usage.outputTokens)}</td>
              <td>{cost === null ? UNKNOWN : formatUsd(cost).replace('$', '')}</td>
            </tr>
          </tbody>
        </table>
        {lines.length > 0 && (
          <ul className="mt-2 grid gap-0.5 border-t pt-2">
            {lines.map((line) => (
              <li className="wrap-anywhere" key={line}>
                {line}
              </li>
            ))}
          </ul>
        )}
        <p className="mt-2 text-muted-foreground">{ESTIMATE_NOTE}</p>
      </PopoverContent>
    </Popover>
  );
}
