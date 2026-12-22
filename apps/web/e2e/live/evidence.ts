import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Locator, Page } from '@playwright/test';
import { MODE } from '../../playwright.live.config';

/**
 * How a scenario ended. Only PASS says that something was shown to work.
 *
 * FAIL is the application not doing what it should. FAIL-SOFT is a run that could not show it
 * either way because of how the model behaved (it did not ask, it sent no reasoning, it
 * finished too soon). SKIPPED: its provider was left out of the run. DRY-NOT-APPLICABLE: a
 * script cannot do what the scenario judges. NOT RUN LIVE: it cannot be staged safely on a paid
 * provider. BUDGET-STOP: the application had counted too much against the provider's ceiling.
 */
export type Status = 'PASS' | 'FAIL' | 'FAIL-SOFT' | 'NOT RUN' | 'NOT RUN LIVE' | 'BLOCKED' | 'SKIPPED' | 'DRY-NOT-APPLICABLE' | 'BUDGET-STOP';

/** Sums over turns: counts, tokens, and the three money figures the application keeps apart. */
export interface Figures {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Reported tokens at the price table: an estimate. */
  estimatedMicroUsd: number;
  /** What the agent itself reported, where it reports a cost. */
  reportedByAgentMicroUsd: number;
  /** Reservation accounting: what the application counts against the spending limit. */
  chargedMicroUsd: number;
}

export interface ScenarioResult {
  id: string;
  name: string;
  status: Status;
  /** False: left out by LIVE_ONLY in the run that wrote this entry. */
  selected: boolean;
  note: string;
  /** The assertion that decided the status: what held on a pass, what did not on a failure. */
  decidedBy: string;
  /** Wall time of the scenario. */
  ms: number | null;
  measurements: Record<string, unknown>;
  /** What the application's overview counted during the scenario, every account included. Null when it could not be read. */
  counted: Figures | null;
}

/** The line under an answer, as the user's screen shows it. A part that is not shown is null. */
export interface DisplayedUsage {
  text: string;
  ending: string | null;
  answeredBy: string | null;
  effort: string | null;
  skills: string | null;
  active: string | null;
  firstOutput: string | null;
  tokensIn: string | null;
  tokensCacheRead: string | null;
  tokensCacheWrite: string | null;
  tokensOut: string | null;
  estimatedCost: string | null;
}

export interface TurnEvidence {
  scenario: string;
  chat: string;
  /** What the scenario asked for: the pair the chat names, and any setting an administrator chose for it. */
  requested: { agent: string; model: string; agentId: string; modelId: string; provider: string; settings: Record<string, unknown> };
  /** What the turn's own record says ran. Null until the turn has ended. */
  effective: {
    agentId: string;
    /** The model id of the application's catalog, which is what it sends to the provider. The provider's own answer is not exposed. */
    modelId: string;
    provider: string | null;
    operation: string | null;
    effort: string | null;
    maxOutputTokens: number | null;
    providerRetries: number | null;
    timeoutSeconds: number | null;
    promptVersion: number | null;
    attempts: unknown[];
    skills: unknown[];
    skillsOutcome: string | null;
    skillsUsed: string[] | null;
  } | null;
  status: string | null;
  errorCode: string | null;
  /** Measured by this test in the browser, from the click on Send. */
  browserMs: { sandboxReadyPill: number | null; firstText: number | null; finished: number | null };
  /** Measured by the API on its own clock, from the start of the turn. */
  serverMs: { sandboxReady: number | null; firstOutput: number | null; active: number | null; waitingForAnswers: number | null } | null;
  sandbox: { created: boolean | null; pooled: boolean | null } | null;
  tokens: { input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null } | null;
  /** Per turn the application exposes two of its three money figures; what the agent reported is kept per chat and on the overview. */
  money: { estimatedMicroUsd: number | null; chargedMicroUsd: number | null } | null;
  displayed: DisplayedUsage | null;
}

const EVIDENCE = fileURLToPath(new URL('../../../../docs/evidence/', import.meta.url));
const MAX_TEXT = 300;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const KEY_SHAPED = /\b(?:sk|rk|pk)-[\w-]{8,}|\bcanary-[\w-]{8,}/g;

/** Values that must never be written anywhere, whatever shape they have. */
const secrets = [process.env['LIVE_ADMIN_EMAIL'], process.env['LIVE_ADMIN_PASSWORD']].filter(
  (value): value is string => value !== undefined && value !== '',
);

/** One line of text that is safe to print or store: no address, nothing key-shaped, at most 300 characters. */
export function clean(text: string): string {
  let safe = text;
  for (const secret of secrets) safe = safe.split(secret).join('[removed]');
  safe = safe.replace(EMAIL, '[e-mail]').replace(KEY_SHAPED, '[removed]').replace(/\s+/g, ' ').trim();
  return safe.length > MAX_TEXT ? `${safe.slice(0, MAX_TEXT - 3)}...` : safe;
}

function cleanValue(value: unknown): unknown {
  if (typeof value === 'string') return clean(value);
  if (Array.isArray(value)) return value.map(cleanValue);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, cleanValue(inner)]));
  }
  return value;
}

/** What went wrong, as one cleaned line. Playwright's call log, which repeats what was typed, is dropped but for one line. */
export function describeFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Playwright colours its messages for a terminal.
  const plain = message.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '');
  const [said = plain, log = ''] = plain.split(/\n\s*Call log:/);
  // Of the call log only the line that names what was waited for: it holds a locator, never typed text.
  const waited = /- (waiting for [^\n]+)/.exec(log)?.[1];
  return clean(waited === undefined ? said : `${said.trim()} (${waited})`);
}

const DURATION = String.raw`(\d+(?:\.\d+)?(?:ms|s)|\d+m \d+s|\d+h \d+m)`;

/** Reads the parts of a usage line from its text, the description of its button included. It has one money figure. */
export function parseUsageLine(text: string): DisplayedUsage {
  const find = (pattern: RegExp): string | null => pattern.exec(text)?.[1] ?? null;
  return {
    text: clean(text),
    ending: find(/(Stopped|Failed|Interrupted)/),
    answeredBy: find(/(Answered by .*? could not be used(?: \([^)]*\))?)/),
    effort: find(/Effort (\w+)/),
    skills: find(/(Skills provisioned: .*?)(?=\. (?:First output|Waited|Worked|Working|Stopped|Failed|Interrupted)|$)/),
    active: find(new RegExp(`(?:Worked for|Stopped after|Failed after|Interrupted after) ${DURATION}`)),
    firstOutput: find(new RegExp(`First output after ${DURATION}`)),
    tokensIn: find(/ input (\d+(?:,\d{3})*)/),
    tokensCacheRead: find(/ cache read (\d+(?:,\d{3})*)/),
    tokensCacheWrite: find(/ cache write (\d+(?:,\d{3})*)/),
    tokensOut: find(/ output (\d+(?:,\d{3})*)/),
    estimatedCost: find(/est\. ((?:< )?\$[\d.,]*\d)/),
  };
}

export const NO_FIGURES: Figures = { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedMicroUsd: 0, reportedByAgentMicroUsd: 0, chargedMicroUsd: 0 };

/**
 * The turns of the record added up by the provider that answered them. The agent's own cost is
 * not in a turn's record, so it stays 0 here; the application's overview has it.
 */
export function totalsByProvider(turns: ReadonlyArray<TurnEvidence>): Record<string, Figures & { completed: number; note: string }> {
  const totals: Record<string, Figures & { completed: number; note: string }> = {};
  for (const turn of turns) {
    const provider = turn.effective?.provider ?? turn.requested.provider;
    const sum = (totals[provider] ??= { ...NO_FIGURES, completed: 0, note: 'From the turn records of this walk-through. reportedByAgentMicroUsd is not kept per turn: see appSpend.' });
    sum.turns += 1;
    if (turn.status === 'completed') sum.completed += 1;
    sum.inputTokens += turn.tokens?.input ?? 0;
    sum.outputTokens += turn.tokens?.output ?? 0;
    sum.cacheReadTokens += turn.tokens?.cacheRead ?? 0;
    sum.cacheWriteTokens += turn.tokens?.cacheWrite ?? 0;
    sum.estimatedMicroUsd += turn.money?.estimatedMicroUsd ?? 0;
    sum.chargedMicroUsd += turn.money?.chargedMicroUsd ?? 0;
  }
  return totals;
}

interface RunRecord {
  scenarios: ScenarioResult[];
  turns: TurnEvidence[];
  [key: string]: unknown;
}

/**
 * The record of one walk-through, written again after every scenario so that a run that dies
 * keeps what it had shown.
 *
 * `LIVE_RECORD_INTO` names an earlier record in docs/evidence (its file name only). The run then
 * writes into that file: the scenarios it ran replace the earlier entries with the same id, with
 * their turns, and everything it did not select stays as it was. That is how one failed scenario
 * is repeated, or a long dry run is done in parts, and there is still one record at the end.
 */
export function openRecord(): { path: string; write: (record: RunRecord, run: Record<string, unknown>) => void } {
  mkdirSync(EVIDENCE, { recursive: true });
  const into = process.env['LIVE_RECORD_INTO'] ?? '';
  let earlier: (RunRecord & { runs?: unknown[] }) | undefined;
  let path: string;
  if (into === '') {
    // A colon is not allowed in a Windows file name.
    path = `${EVIDENCE}live-validation-${MODE}-${new Date().toISOString().replace(/:/g, '-')}.json`;
  } else {
    if (!new RegExp(`^live-validation-${MODE}-[\\w.-]+\\.json$`).test(into)) {
      throw new Error(`LIVE_RECORD_INTO must be the file name of a ${MODE} record in docs/evidence, for example live-validation-${MODE}-2026-12-22T10-00-00.000Z.json.`);
    }
    path = `${EVIDENCE}${into}`;
    if (!existsSync(path)) throw new Error(`LIVE_RECORD_INTO names ${into}, which is not in docs/evidence.`);
    earlier = JSON.parse(readFileSync(path, 'utf8')) as RunRecord & { runs?: unknown[] };
  }
  const write = (record: RunRecord, run: Record<string, unknown>): void => {
    const ran = new Set(record.scenarios.filter((scenario) => scenario.selected).map((scenario) => scenario.id));
    const before = new Map((earlier?.scenarios ?? []).map((scenario) => [scenario.id, scenario]));
    const scenarios = [
      // Entries of this run, except where it left a scenario out that the earlier record has.
      ...record.scenarios.map((scenario) => (scenario.selected ? scenario : (before.get(scenario.id) ?? scenario))),
      // Earlier entries this run has not come to yet.
      ...(earlier?.scenarios ?? []).filter((scenario) => !record.scenarios.some((current) => current.id === scenario.id)),
    ];
    const turns = [...(earlier?.turns ?? []).filter((turn) => !ran.has(turn.scenario)), ...record.turns];
    const merged = { ...record, scenarios, turns, totalsByProvider: totalsByProvider(turns), runs: [...(earlier?.runs ?? []), run] };
    writeFileSync(path, `${JSON.stringify(cleanValue(merged), null, 2)}\n`);
  };
  return { path, write };
}

/**
 * A screenshot for the evidence folder, only when asked for (`SCREENSHOTS=1`). Anything that
 * shows an account is covered.
 */
export async function evidenceShot(page: Page, name: string, mask: Locator[] = []): Promise<void> {
  if (process.env['SCREENSHOTS'] !== '1') return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.screenshot({ path: `${EVIDENCE}${MODE}-${name}.png`, mask });
}
