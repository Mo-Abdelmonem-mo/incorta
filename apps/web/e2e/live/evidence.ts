import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Locator, Page } from '@playwright/test';
import { MODE } from '../../playwright.live.config';

/**
 * FAIL is the application not doing what it should. FAIL-SOFT is a run that could not show it
 * either way because of how the model behaved (it did not ask, it finished too soon).
 */
export type Status = 'PASS' | 'FAIL' | 'FAIL-SOFT' | 'NOT RUN' | 'BLOCKED';

export interface ScenarioResult {
  id: string;
  name: string;
  status: Status;
  note: string;
  ms: number | null;
  measurements: Record<string, unknown>;
}

/** The line under an answer, as the user's screen shows it. A part that is not shown is null. */
export interface DisplayedUsage {
  text: string;
  ending: string | null;
  active: string | null;
  firstOutput: string | null;
  tokensIn: string | null;
  tokensOut: string | null;
  estimatedCost: string | null;
}

export interface TurnEvidence {
  scenario: string;
  chat: string;
  agent: string;
  model: string;
  provider: string;
  status: string | null;
  /** Measured by this test in the browser, from the click on Send. */
  browserMs: { sandboxReadyPill: number | null; firstText: number | null; finished: number | null };
  displayed: DisplayedUsage | null;
  /** The same turn in the user's own turn list (GET /api/chats/:id/turns). Not all of it is on the screen. */
  record: Record<string, number | boolean | string | null> | null;
}

const EVIDENCE = fileURLToPath(new URL('../../../../docs/evidence/', import.meta.url));
const MAX_TEXT = 200;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const KEY_SHAPED = /\b(?:sk|rk|pk)-[\w-]{8,}|\bcanary-[\w-]{8,}/g;

/** Values that must never be written anywhere, whatever shape they have. */
const secrets = [process.env['LIVE_ADMIN_EMAIL'], process.env['LIVE_ADMIN_PASSWORD']].filter(
  (value): value is string => value !== undefined && value !== '',
);

/** One line of text that is safe to print or store: no address, nothing key-shaped, at most 200 characters. */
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

/** What went wrong, as one cleaned line. Playwright's call log, which repeats what was typed, is dropped. */
export function describeFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Playwright colours its messages for a terminal.
  const plain = message.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '');
  return clean(plain.split(/\n\s*Call log:/)[0] ?? plain);
}

const DURATION = String.raw`(\d+(?:\.\d+)? (?:ms|s)|\d+ m \d+ s|\d+ h \d+ m)`;

/** Reads the parts of a usage line from its text. The line has no cache tokens and one money figure. */
export function parseUsageLine(text: string): DisplayedUsage {
  const find = (pattern: RegExp): string | null => pattern.exec(text)?.[1] ?? null;
  return {
    text: clean(text),
    ending: find(/(Stopped|Failed|Interrupted)/),
    active: find(new RegExp(`Active ${DURATION}`)),
    firstOutput: find(new RegExp(`First output ${DURATION}`)),
    tokensIn: find(/([\d,]+) in\b/),
    tokensOut: find(/([\d,]+) out\b/),
    estimatedCost: find(/est\. ((?:< )?\$[\d.,]*\d)/),
  };
}

export function writeEvidence(evidence: Record<string, unknown>): string {
  mkdirSync(EVIDENCE, { recursive: true });
  // A colon is not allowed in a Windows file name.
  const stamp = new Date().toISOString().replace(/:/g, '-');
  const path = `${EVIDENCE}live-validation-${MODE}-${stamp}.json`;
  writeFileSync(path, `${JSON.stringify(cleanValue(evidence), null, 2)}\n`);
  return path;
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
