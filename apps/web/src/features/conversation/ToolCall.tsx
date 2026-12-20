import type { DynamicToolUIPart, ToolUIPart } from 'ai';
import { getToolName } from 'ai';
import { BanIcon, ChevronDownIcon, CircleAlertIcon, CircleCheckIcon, LoaderCircleIcon, WrenchIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { Tool, ToolContent, ToolInput, ToolOutput } from '@/components/ai-elements/tool';
import { CollapsibleTrigger } from '@/components/ui/collapsible';

export type ToolPart = ToolUIPart | DynamicToolUIPart;

type ToolCallState = 'running' | 'done' | 'failed' | 'unfinished';

/**
 * What to say about a tool call. A call with no result is only "running" while its turn is:
 * in a turn that was stopped or failed it never finished, and saying otherwise would be wrong.
 */
export function toolCallState(part: Pick<ToolPart, 'state'>, turnIsLive: boolean): ToolCallState {
  switch (part.state) {
    case 'output-available':
      return 'done';
    case 'output-error':
    case 'output-denied':
      return 'failed';
    default:
      return turnIsLive ? 'running' : 'unfinished';
  }
}

const STATES: Readonly<Record<ToolCallState, { label: string; tone: string; icon: ReactNode }>> = {
  running: { label: 'Running', tone: 'text-heading', icon: <LoaderCircleIcon aria-hidden className="size-3.5 motion-safe:animate-spin" /> },
  done: { label: 'Done', tone: 'text-success', icon: <CircleCheckIcon aria-hidden className="size-3.5" /> },
  failed: { label: 'Failed', tone: 'text-destructive', icon: <CircleAlertIcon aria-hidden className="size-3.5" /> },
  unfinished: { label: 'Did not finish', tone: 'text-muted-foreground', icon: <BanIcon aria-hidden className="size-3.5" /> },
};

/** One tool call, collapsed by default: its name and state, with input and result inside. */
export function ToolCall({ part, turnIsLive }: { part: ToolPart; turnIsLive: boolean }) {
  const state = STATES[toolCallState(part, turnIsLive)];
  return (
    <Tool className="mb-0 bg-paper">
      <CollapsibleTrigger className="flex w-full items-center justify-between gap-3 rounded-md px-3 py-2 text-left">
        <span className="flex min-w-0 items-center gap-2">
          <WrenchIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate font-mono font-semibold text-[13px] text-foreground">{part.title ?? getToolName(part)}</span>
          <span className={`inline-flex shrink-0 items-center gap-1 font-semibold text-xs ${state.tone}`}>
            {state.icon}
            {state.label}
          </span>
        </span>
        <ChevronDownIcon aria-hidden className="size-4 shrink-0 text-muted-foreground group-data-[state=open]:rotate-180" />
      </CollapsibleTrigger>
      <ToolContent className="border-t p-3">
        <ToolInput input={part.input} />
        <ToolOutput errorText={part.errorText} output={part.output} />
      </ToolContent>
    </Tool>
  );
}
