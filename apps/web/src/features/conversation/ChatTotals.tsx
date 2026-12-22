import type { TurnUsage } from '@/api/types';
import { formatCompact, formatCount, formatDurationShort, formatUsd } from '@/lib/format';
import { ESTIMATE_NOTE } from './TurnUsageLine';

export interface ChatTotals {
  /** Turns that have ended, however they ended. A running turn is not counted yet. */
  turns: number;
  /** Sums of what was reported. Null when no turn reported the value: never a zero in its place. */
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  costMicroUsd: number | null;
  /** How many of the turns the estimate covers. */
  costedTurns: number;
  activeMs: number | null;
}

const sum = (values: ReadonlyArray<number | null>): number | null => {
  const known = values.filter((value) => value !== null);
  return known.length === 0 ? null : known.reduce((total, value) => total + value, 0);
};

/** What the chat's finished turns took together, from the same records as the lines under the answers. */
export function chatTotals(usage: ReadonlyArray<TurnUsage>): ChatTotals {
  const ended = usage.filter((turn) => turn.status !== 'running' && turn.status !== 'awaiting_answer');
  return {
    turns: ended.length,
    inputTokens: sum(ended.map((turn) => turn.inputTokens)),
    outputTokens: sum(ended.map((turn) => turn.outputTokens)),
    cacheReadTokens: sum(ended.map((turn) => turn.cacheReadTokens)),
    cacheWriteTokens: sum(ended.map((turn) => turn.cacheWriteTokens)),
    costMicroUsd: sum(ended.map((turn) => turn.usageCostMicroUsd)),
    costedTurns: ended.filter((turn) => turn.usageCostMicroUsd !== null).length,
    activeMs: sum(ended.map((turn) => turn.activeMs)),
  };
}

const turnsText = (count: number): string => `${formatCount(count)} ${count === 1 ? 'turn' : 'turns'}`;

/** The closed line: "This chat: 3 turns · 48.2k tokens · est. $0.0123". */
export function totalsSummary(totals: ChatTotals): string {
  const tokens = sum([totals.inputTokens, totals.outputTokens, totals.cacheReadTokens, totals.cacheWriteTokens]);
  return [
    `This chat: ${turnsText(totals.turns)}`,
    ...(tokens === null ? [] : [`${formatCompact(tokens)} tokens`]),
    ...(totals.costMicroUsd === null ? [] : [`est. ${formatUsd(totals.costMicroUsd)}`]),
  ].join(' \u00b7 ');
}

/** The rows behind the line, known values only. */
export function totalsRows(totals: ChatTotals): Array<[term: string, value: string]> {
  const rows: Array<[string, string]> = [['Turns', formatCount(totals.turns)]];
  const add = (term: string, value: number | null, format: (value: number) => string): void => {
    if (value !== null) rows.push([term, format(value)]);
  };
  add('Input tokens', totals.inputTokens, formatCount);
  add('Output tokens', totals.outputTokens, formatCount);
  add('Cache-read tokens', totals.cacheReadTokens, formatCount);
  add('Cache-write tokens', totals.cacheWriteTokens, formatCount);
  add('Working time', totals.activeMs, formatDurationShort);
  if (totals.costMicroUsd !== null) {
    const partial = totals.costedTurns < totals.turns ? ` (${formatCount(totals.costedTurns)} of ${turnsText(totals.turns)} reported tokens)` : '';
    rows.push(['Estimated cost', `${formatUsd(totals.costMicroUsd)}${partial}`]);
  }
  return rows;
}

/**
 * The open chat's running total, between its header and the conversation. The rows are closed until asked for. Token
 * counts are as the agents reported them; the money is the same estimate as under each answer.
 */
export function ChatTotalsLine({ usage }: { usage: ReadonlyArray<TurnUsage> }) {
  const totals = chatTotals(usage);
  if (totals.turns === 0) return null;
  return (
    <details className="shrink-0 border-b px-4 py-1 text-muted-foreground text-xs" data-slot="chat-totals">
      <summary className="w-fit cursor-pointer rounded-sm py-1 tabular-nums pointer-coarse:py-3">{totalsSummary(totals)}</summary>
      <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 tabular-nums">
        {totalsRows(totals).map(([term, value]) => (
          <div className="contents" key={term}>
            <dt>{term}</dt>
            <dd className="text-foreground">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-1">
        Tokens are as the agents reported them. Working time excludes waiting for your answers.
        {totals.costMicroUsd !== null && ` ${ESTIMATE_NOTE}`}
      </p>
    </details>
  );
}
