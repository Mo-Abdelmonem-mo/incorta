import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type BrowserContext, expect, type Frame, type Locator, type Page, test, type WebSocket } from '@playwright/test';
import { LIVE, MODE } from '../../playwright.live.config';
import type { CatalogView, ChatUsage, ChatUsagePage, LimitsView, Overview, ProviderId, Route, RoutingView, SkillsView } from '../../src/api/admin';
import type { ProvidersView } from '../../src/api/providers';
import type { OpenChat, TurnUsage, WorkspaceFile } from '../../src/api/types';
import { formatDuration, formatUsd } from '../../src/lib/format';
import { ADMIN_EMAIL, ADMIN_PASSWORD, ASK, BUILD, composer, conversation, deleteAllChats, DOWN, openAdminScreen, REPLY, sidebarChats, SLOW, usageLine } from '../support';
import { clean, describeFailure, evidenceShot, type Figures, NO_FIGURES, openRecord, parseUsageLine, type ScenarioResult, type Status, type TurnEvidence } from './evidence';
import {
  CLAUDE_CODE_HAIKU,
  CLAUDE_CODE_SONNET,
  CODEX_MINI,
  ENABLED,
  EXTRAS,
  limitProblems,
  MAX_USD,
  ONLY,
  OPENCODE_GPT,
  OPENCODE_HAIKU,
  OPENCODE_MINI,
  OPENCODE_SONNET,
  PAID_PAIRS,
  type Pair,
  pastStopLine,
  prefer,
  PROVIDER_IDS,
  STOP_SHARE,
  type TurnPlan,
  turns as plan,
} from './plan';

/**
 * One walk through the workspace as a user and as an administrator, recorded scenario by
 * scenario. A scenario that fails is written down and the walk goes on; the record is written
 * again after every scenario.
 *
 * Dry mode runs against the scripted provider and proves this file, not a provider. Live mode
 * (see playwright.live.config.ts) drives the owner's running application, which calls the real
 * providers: every turn below is then a paid request, on the cheapest model of its provider.
 */

/** A turn's record as the API returns it; the web app's own type leaves two of its fields out. */
type TurnRow = TurnUsage & { sandboxPooled?: boolean | null; errorCode?: string | null };
type Measurements = Record<string, unknown>;

/** Prompt markers of the scripted provider that e2e/support.ts does not export (apps/api/test/support/scripted-provider.ts). */
const run = (command: string): string => `SCRIPT-RUN:${Buffer.from(command).toString('base64')}.`;
const RUN_DONE = 'The command has finished.';

/** The version this repository's own web app is built with, which the package mirror is known to serve (preview-hmr.integration.test.ts). */
const VITE_VERSION = '8.4.4';
const COUNT_TO = 600;
const NOTE_TEXT = 'The heron lands at noon.';
/** Prints eight random hex digits and keeps a copy: a value that exists only in the turn's tool result and in the workspace. */
const TOKEN_COMMAND = "head -c 4 /dev/urandom | od -An -tx1 | tr -d ' \\n' | tee /workspace/token.txt";
const SUM = { prompt: 'What is 37 * 43 - 29? Work it out step by step before you answer, then reply with only the final number.', answer: '1562' };

const TURN_TIMEOUT = LIVE ? 300_000 : 180_000;
const ENDED: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
const ALWAYS: ReadonlySet<string> = new Set(['usage-lines', 'totals']);

/** The model, not the application, kept the scenario from showing anything. */
class Inconclusive extends Error {}
/** The scenario was not attempted, for the reason given. */
class NotRun extends Error {}
class Skipped extends Error {}
class Unsupported extends Error {}
class DryNotApplicable extends Error {}
class NotRunLive extends Error {}

const STATUS_OF = (error: unknown): Status =>
  error instanceof Skipped ? 'SKIPPED'
  : error instanceof Unsupported ? 'UNSUPPORTED'
  : error instanceof DryNotApplicable ? 'DRY-NOT-APPLICABLE'
  : error instanceof NotRunLive ? 'NOT RUN LIVE'
  : error instanceof NotRun ? 'NOT RUN'
  : error instanceof Inconclusive ? 'FAIL-SOFT'
  : 'FAIL';

const sendButton = (page: Page): Locator => page.getByRole('button', { name: 'Send message' });
/** Exact, because the overview has a 'Stop the turn started ...' button per running turn, which opens a dialog. */
const stopButton = (page: Page): Locator => page.getByRole('button', { name: 'Stop the turn', exact: true });
const pill = (page: Page, label: string): Locator => page.getByRole('status').filter({ hasText: label });
const assistantMessages = (page: Page): Locator => conversation(page).locator('.is-assistant');
/** Tool calls, told apart from the reasoning block (also collapsible) by their state label. */
const toolCalls = (message: Locator): Locator => message.locator('[data-slot=collapsible-trigger]').filter({ hasText: /Running|Done|Failed|Did not finish/ });
const reasoning = (message: Locator): Locator => message.locator('[data-slot=collapsible-trigger]').filter({ hasText: /Thought|Thinking/ });
/** The answer's own text: the markdown blocks, without reasoning, tool calls or the usage line. */
const answerText = async (message: Locator): Promise<string> => (await message.locator('.size-full').allInnerTexts()).join('\n');
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const region = (page: Page, name: string): Locator => page.getByRole('region', { name, exact: true });
const digits = (): string => String(1000 + Math.floor(Math.random() * 9000));

async function getJson<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path);
  if (!response.ok()) throw new Error(`GET ${path} answered ${response.status()}.`);
  return (await response.json()) as T;
}

/** Changes something through the control center's API. A refusal is an error that names the route and the status, never the body. */
async function change(page: Page, method: 'put' | 'post' | 'delete', path: string, data?: unknown): Promise<unknown> {
  const response = await page.request[method](path, data === undefined ? {} : { data });
  if (!response.ok()) throw new Error(`${method.toUpperCase()} ${path} answered ${response.status()}.`);
  return response.status() === 204 ? undefined : response.json().catch(() => undefined);
}

/** Records the assertion that decides a scenario, or fails with it. */
function decide(measurements: Measurements, assertion: string, held: boolean, seen = ''): void {
  if (!held) throw new Error(`Did not hold: ${assertion}${seen === '' ? '' : ` (${seen})`}`);
  measurements['decidedBy'] = assertion;
}

/** Signs in to the control center. A failure never repeats what was typed. */
async function signIn(page: Page): Promise<void> {
  const email = LIVE ? process.env['LIVE_ADMIN_EMAIL'] : ADMIN_EMAIL;
  const password = LIVE ? process.env['LIVE_ADMIN_PASSWORD'] : ADMIN_PASSWORD;
  if (email === undefined || email === '' || password === undefined || password === '') {
    throw new Error('Set LIVE_ADMIN_EMAIL and LIVE_ADMIN_PASSWORD in the environment (the account from `pnpm admin:create`).');
  }
  try {
    await page.goto('/admin');
    await page.getByLabel('E-mail address').fill(email);
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible({ timeout: 30_000 });
  } catch {
    throw new Error('Could not sign in to the Control Center with the configured administrator account.');
  }
}

/** Chooses the agent and model on the new-chat screen, and checks the screen shows that choice. */
async function pick(page: Page, pair: Pair): Promise<void> {
  await page.getByRole('combobox', { name: 'Agent' }).click();
  await page.getByRole('option', { name: pair.agent, exact: true }).click();
  const model = page.getByRole('combobox', { name: 'Model' });
  await model.click();
  await expect(page.getByRole('listbox')).toBeVisible();
  const option = page.getByRole('option', { name: new RegExp(`^${escapeRegExp(pair.model)}`) });
  const offered = (await option.count()) === 1;
  const configured = offered && !(await option.innerText()).includes('not configured');
  if (!offered || !configured) {
    await page.keyboard.press('Escape');
    throw new NotRun(offered ? `${pair.provider} is not configured on this server, so ${pair.agent} with ${pair.model} cannot run` : `${pair.agent} with ${pair.model} is not offered`);
  }
  await option.click();
  await expect(model).toContainText(pair.model);
}

/** Whether another user is offered the pair on the new-chat screen. */
async function isOffered(visitor: Page, pair: Pair): Promise<boolean> {
  await visitor.goto('/');
  await visitor.getByRole('combobox', { name: 'Agent' }).click();
  await visitor.getByRole('option', { name: pair.agent, exact: true }).click();
  await visitor.getByRole('combobox', { name: 'Model' }).click();
  await expect(visitor.getByRole('listbox')).toBeVisible();
  const count = await visitor.getByRole('option', { name: new RegExp(`^${escapeRegExp(pair.model)}`) }).count();
  await visitor.keyboard.press('Escape');
  return count > 0;
}

/** The value under a label in the overview's figures. */
const figure = async (page: Page, label: string): Promise<string> => (await page.locator(`dt:text-is("${label}") + dd`).first().innerText()).trim();

const figuresOf = (overview: Overview): Figures => ({
  turns: overview.totals.turns,
  inputTokens: overview.totals.inputTokens,
  outputTokens: overview.totals.outputTokens,
  cacheReadTokens: overview.totals.cacheReadTokens,
  cacheWriteTokens: overview.totals.cacheWriteTokens,
  estimatedMicroUsd: overview.totals.usageCostMicroUsd,
  reportedByAgentMicroUsd: overview.totals.reportedCostMicroUsd,
  chargedMicroUsd: overview.totals.chargedMicroUsd,
});
const difference = (after: Figures, before: Figures): Figures =>
  Object.fromEntries((Object.keys(NO_FIGURES) as Array<keyof Figures>).map((key) => [key, after[key] - before[key]])) as unknown as Figures;
const chargedOf = (overview: Overview): Record<ProviderId, number> => ({
  anthropic: overview.providers.find((provider) => provider.id === 'anthropic')?.chargedMicroUsd ?? 0,
  openai: overview.providers.find((provider) => provider.id === 'openai')?.chargedMicroUsd ?? 0,
});

/** A picture drawn for this run only: a filled circle and a four-digit number. Nothing from anywhere else is in it. */
async function drawPicture(page: Page): Promise<{ buffer: Buffer; number: string; colour: string; width: number }> {
  const palette: ReadonlyArray<readonly [string, string]> = [['red', '#d81e1e'], ['green', '#1c9c3c'], ['blue', '#1e50d8'], ['orange', '#f08a00'], ['purple', '#8a2be2']];
  const [colour, fill] = palette[Math.floor(Math.random() * palette.length)] ?? ['red', '#d81e1e'];
  const number = digits();
  const width = 640;
  const dataUrl = await page.evaluate(
    ([text, paint, size]) => {
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = 320;
      const context = canvas.getContext('2d');
      if (context === null) return '';
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.fillStyle = paint;
      context.beginPath();
      context.arc(110, 160, 80, 0, Math.PI * 2);
      context.fill();
      context.fillStyle = '#000000';
      context.font = 'bold 150px sans-serif';
      context.textBaseline = 'middle';
      context.fillText(text, 230, 165);
      return canvas.toDataURL('image/png');
    },
    [number, fill, width] as const,
  );
  const buffer = Buffer.from(dataUrl.split(',')[1] ?? '', 'base64');
  if (buffer.byteLength === 0) throw new Error('The picture could not be drawn in the page.');
  return { buffer, number, colour, width };
}

/** How often a word occurs in the pinned adapter of an agent, read from the installed package: what the adapter can do is in its code. */
function adapterMentions(adapter: string, word: string): { version: string; count: number } | undefined {
  const root = fileURLToPath(new URL(`../../../api/node_modules/@ai-sdk/${adapter}/`, import.meta.url));
  try {
    const version = (JSON.parse(readFileSync(`${root}package.json`, 'utf8')) as { version: string }).version;
    const code = ['dist/index.js', 'dist/bridge/index.mjs'].map((file) => readFileSync(`${root}${file}`, 'utf8')).join('\n');
    return { version, count: code.split(word).length - 1 };
  } catch {
    return undefined;
  }
}

/**
 * What must happen whatever becomes of the test: the application is given back as it was found
 * and the record of the turns that ran is written. Playwright awaits this hook after a
 * timeout too, which it does not do for a `finally` in the test body.
 */
let conclude: (() => Promise<void>) | undefined;
test.afterEach(async () => {
  await conclude?.();
});

test('walks through the workspace and the control center, and records what each scenario showed', async ({ page, browser }) => {
  test.setTimeout(LIVE ? 44 * 60_000 : 30 * 60_000);
  const startedAt = new Date().toISOString();
  const record = openRecord();
  const results: ScenarioResult[] = [];
  const turns: TurnEvidence[] = [];
  const preflight: Record<string, unknown> = {};
  const totals: Record<string, unknown> = {};
  const spend: { before?: Record<ProviderId, number>; after?: Record<ProviderId, number> } = {};
  const chatMoney: Record<string, unknown> = {};
  /** Providers a turn may be sent to in this run: named in LIVE_PROVIDERS, with a credential and a limit above 0. */
  const usable = new Set<ProviderId>();
  const providerOf = new Map<string, ProviderId>();
  const session: { context: BrowserContext | undefined; admin: Page | undefined } = { context: undefined, admin: undefined };

  interface ChatRef {
    id: string;
    pair: Pair;
    turns: number;
    /** The page the chat is open in: the user's, or the control center for a playground run. */
    target: Page;
  }
  const chats = new Map<string, ChatRef>();

  /**
   * What this run changed in the control center and has not yet put back. A scenario's changes
   * are undone when it ends; whatever is still listed is undone when the test ends, also after a
   * timeout.
   */
  const undo: Array<{ what: string; scope: 'scenario' | 'run'; put: () => Promise<unknown> }> = [];
  const undoChanges = async (scope: 'scenario' | 'run'): Promise<void> => {
    for (let index = undo.length - 1; index >= 0; index -= 1) {
      const entry = undo[index];
      if (entry === undefined || (scope === 'scenario' && entry.scope !== 'scenario')) continue;
      undo.splice(index, 1);
      const ok = await entry.put().then(() => true, () => false);
      if (!ok) {
        console.error(`RESTORE FAILED: ${entry.what}. Check the control center.`);
        results.push({ id: `restore-${results.length}`, name: 'The application is given back as it was found', status: 'FAIL', selected: true, note: entry.what, decidedBy: 'the change could not be put back', ms: null, measurements: {}, counted: null });
      }
    }
  };
  const adminPage = (): Page => {
    if (session.admin === undefined) throw new NotRun('the administrator is not signed in');
    return session.admin;
  };

  const writeRecord = (): void => {
    record.write(
      {
        mode: MODE,
        provider: LIVE ? 'real model providers, paid requests' : 'scripted local stand-in: not evidence of a live provider integration',
        precheck: preflight,
        scenarios: results,
        turns,
        appSpend: {
          what: "What the application itself counts against each provider's spending limit (reservation accounting, all time on this server), read from the control center before the first and after the last scenario.",
          beforeMicroUsd: spend.before ?? null,
          afterMicroUsd: spend.after ?? null,
          ceilingsUsd: MAX_USD,
        },
        chats: chatMoney,
        appTotals: totals,
      },
      { startedAt, finishedAt: new Date().toISOString(), providers: [...ENABLED], only: ONLY === undefined ? null : [...ONLY], extras: EXTRAS },
    );
  };

  const note = (id: string, name: string, status: Status, text: string, selected = true): void => {
    results.push({ id, name, status, selected, note: clean(text), decidedBy: '', ms: null, measurements: {}, counted: null });
    console.log(`${status.padEnd(18)} ${id.padEnd(22)} ${name}${text === '' ? '' : ` | ${clean(text)}`}`);
  };

  interface Spec {
    id: string;
    name: string;
    /** Turns it starts at each provider, given the providers of this run. */
    turns: TurnPlan;
    /** Providers it cannot do without. */
    needs?: ReadonlyArray<ProviderId>;
    /** Kept from the earlier walk-through: taken in a live run only with LIVE_EXTRAS=1 or by name. */
    extra?: boolean;
    body: (measurements: Measurements) => Promise<string>;
  }

  /** Whether the run takes the scenario, and if not, why. */
  const left = (spec: Spec): { status: Status; reason: string; selected: boolean } | undefined => {
    if (ONLY !== undefined && !ONLY.has(spec.id) && !ALWAYS.has(spec.id)) return { status: 'NOT RUN', reason: 'not selected by LIVE_ONLY in this run', selected: false };
    if (spec.extra === true && !EXTRAS && ONLY === undefined) return { status: 'NOT RUN', reason: 'an extra from the earlier walk-through: set LIVE_EXTRAS=1 or name it in LIVE_ONLY', selected: true };
    const missing = (spec.needs ?? []).filter((provider) => !ENABLED.has(provider));
    if (missing.length > 0) return { status: 'SKIPPED', reason: `${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} not in LIVE_PROVIDERS for this run`, selected: true };
    return undefined;
  };

  /** Runs one scenario. Its failure is recorded, never thrown; no turn of its is left running and no change of its is left in place. */
  const scenario = async (spec: Spec): Promise<void> => {
    const { id, name } = spec;
    const out = left(spec);
    if (out !== undefined) {
      note(id, name, out.status, out.reason, out.selected);
      writeRecord();
      return;
    }
    let before: Overview | undefined;
    if (session.admin !== undefined) before = await getJson<Overview>(session.admin, '/api/admin/overview?days=7').catch(() => undefined);
    if (before !== undefined) {
      // The application's own count decides, not this file's arithmetic.
      const past = pastStopLine(chargedOf(before), MAX_USD).filter((provider) => spec.turns[provider] > 0);
      if (past.length > 0) {
        note(id, name, 'BUDGET-STOP', `the application has counted more than ${STOP_SHARE * 100} % of the ceiling given for ${past.join(' and ')}, so no new scenario is started there`);
        writeRecord();
        return;
      }
    } else if (PROVIDER_IDS.some((provider) => MAX_USD[provider] !== undefined && spec.turns[provider] > 0)) {
      note(id, name, 'BUDGET-STOP', 'the application\u2019s count could not be read, so it is not known whether the ceiling of this run still holds');
      writeRecord();
      return;
    }
    const measurements: Measurements = {};
    const started = Date.now();
    const { status, text } = await test.step(`${id} ${name}`, async (): Promise<{ status: Status; text: string }> => {
      // Called inside a promise: a body that is not async may throw before it returns one.
      const outcome = await Promise.resolve().then(() => spec.body(measurements)).then(
        (said): { status: Status; text: string } => ({ status: 'PASS', text: said }),
        (error: unknown) => ({ status: STATUS_OF(error), text: describeFailure(error) }),
      );
      // A turn left running would count against the limit on turns running at once.
      for (const target of [page, session.admin]) {
        try {
          if (target !== undefined && (await stopButton(target).isVisible())) {
            await stopButton(target).click();
            await expect(sendButton(target)).toBeVisible({ timeout: 30_000 });
          }
        } catch {
          // The next scenario finds out.
        }
      }
      await undoChanges('scenario');
      return outcome;
    });
    const after = session.admin === undefined ? undefined : await getJson<Overview>(session.admin, '/api/admin/overview?days=7').catch(() => undefined);
    const decided = measurements['decidedBy'];
    const decidedBy = status === 'PASS' && typeof decided === 'string' ? decided : text;
    delete measurements['decidedBy'];
    results.push({
      id,
      name,
      status,
      selected: true,
      note: clean(text),
      decidedBy: clean(decidedBy),
      ms: Date.now() - started,
      measurements,
      counted: before === undefined || after === undefined ? null : difference(figuresOf(after), figuresOf(before)),
    });
    console.log(`${status.padEnd(18)} ${id.padEnd(22)} ${name}${text === '' ? '' : ` | ${clean(text)}`}`);
    writeRecord();
  };

  interface Sent {
    chatId: string;
    /** Position of the turn in its chat's turn list. */
    index: number;
    clickedAt: number;
    target: Page;
    answer: Locator;
    evidence: TurnEvidence;
    watch: { done: boolean; following: Promise<void> };
  }
  interface Upload {
    name: string;
    mimeType: string;
    buffer: Buffer;
  }

  /**
   * Types a message and sends it: in a new chat with the given agent and model, or in the chat
   * already made under that label. `settings` is what an administrator set for the turn, for the record.
   */
  const send = async (scenarioId: string, label: string, pair: Pair, prompt: string, files: Upload[] = [], settings: Record<string, unknown> = {}): Promise<Sent> => {
    if (!ENABLED.has(pair.provider)) throw new Skipped(`${pair.provider} is not in LIVE_PROVIDERS for this run`);
    if (!usable.has(pair.provider)) throw new NotRun(`${pair.provider} is not configured on this server`);
    const existing = chats.get(label);
    const target = existing?.target ?? page;
    let answered = 0;
    if (existing === undefined) {
      await page.goto('/');
      await expect(composer(page)).toBeVisible();
      await pick(page, pair);
    } else {
      if (target === page && !page.url().endsWith(`/c/${existing.id}`)) await page.goto(`/c/${existing.id}`);
      await expect(composer(target)).toBeVisible();
      await expect(sendButton(target)).toBeVisible();
      answered = await assistantMessages(target).count();
    }
    await composer(target).fill(prompt);
    if (files.length > 0) {
      await target.locator('input[type=file][multiple]').setInputFiles(files);
      for (const file of files) await expect(target.getByRole('list', { name: 'Attached files' })).toContainText(file.name);
    }
    const clickedAt = Date.now();
    await sendButton(target).click();
    if (existing === undefined) await page.waitForURL(/\/c\/[0-9a-f-]{36}$/);
    const chat = existing ?? { id: page.url().split('/c/')[1] ?? '', pair, turns: 0, target: page };
    chats.set(label, chat);
    const evidence: TurnEvidence = {
      scenario: scenarioId,
      chat: label,
      requested: { agent: pair.agent, model: pair.model, agentId: pair.agentId, modelId: pair.modelId, provider: pair.provider, settings },
      effective: null,
      status: null,
      errorCode: null,
      browserMs: { sandboxReadyPill: null, firstText: null, finished: null },
      serverMs: null,
      sandbox: null,
      tokens: null,
      money: null,
      displayed: null,
    };
    turns.push(evidence);
    chat.turns += 1;
    const answer = assistantMessages(target).nth(answered);
    // The browser's own clock, for every turn: when the sandbox pill said ready (a new chat only) and when the answer first showed something.
    const watch = { done: false, following: Promise.resolve() };
    const giveUpAt = Date.now() + TURN_TIMEOUT + 60_000;
    watch.following = (async () => {
      while (!watch.done && Date.now() < giveUpAt && (evidence.browserMs.firstText === null || (existing === undefined && evidence.browserMs.sandboxReadyPill === null))) {
        if (existing === undefined && evidence.browserMs.sandboxReadyPill === null && (await pill(target, 'Sandbox ready').count()) > 0) {
          evidence.browserMs.sandboxReadyPill = Date.now() - clickedAt;
        }
        if (evidence.browserMs.firstText === null && ((await answerText(answer)).trim() !== '' || (await reasoning(answer).count()) > 0)) {
          evidence.browserMs.firstText = Date.now() - clickedAt;
        }
        await target.waitForTimeout(100);
      }
    })().catch(() => undefined);
    return { chatId: chat.id, index: chat.turns - 1, clickedAt, target, answer, evidence, watch };
  };

  /** Waits until the turn's own record says what `until` wants, and returns it. */
  const turnRecord = async (sent: Sent, until: (status: string) => boolean, timeout = TURN_TIMEOUT): Promise<TurnRow> => {
    const deadline = Date.now() + timeout;
    for (;;) {
      const found = (await getJson<TurnRow[]>(sent.target, `/api/chats/${sent.chatId}/turns`))[sent.index];
      if (found !== undefined && until(found.status)) return found;
      const refusal = sent.target.getByRole('alert').first();
      if (found === undefined && Date.now() > sent.clickedAt + 10_000 && (await refusal.isVisible())) {
        // The server refused the message, so no turn exists: it is not counted as one.
        sent.watch.done = true;
        const chat = chats.get(sent.evidence.chat);
        if (chat !== undefined) chat.turns -= 1;
        turns.splice(turns.indexOf(sent.evidence), 1);
        throw new Error(`The message was refused: ${await refusal.innerText()}`);
      }
      if (Date.now() > deadline) throw new Error(`The turn was still ${found?.status ?? 'not started'} after ${formatDuration(timeout)}.`);
      await sent.target.waitForTimeout(500);
    }
  };

  /** Waits until the answer shows its first text. */
  const firstText = async (sent: Sent): Promise<void> => {
    await expect.poll(async () => (await answerText(sent.answer)).trim().length, { timeout: TURN_TIMEOUT, intervals: [100] }).toBeGreaterThan(0);
  };

  /** Waits for the turn to end, keeps what its record says, then reads the line the page shows under it. */
  const finish = async (sent: Sent, timeout = TURN_TIMEOUT): Promise<TurnRow> => {
    let ended: TurnRow;
    try {
      ended = await turnRecord(sent, (status) => ENDED.has(status), timeout);
    } finally {
      sent.watch.done = true;
      await sent.watch.following;
    }
    const { evidence } = sent;
    evidence.browserMs.finished = Date.now() - sent.clickedAt;
    evidence.status = ended.status;
    evidence.errorCode = ended.errorCode ?? null;
    evidence.effective = {
      agentId: ended.agentId,
      modelId: ended.modelId,
      provider: providerOf.get(ended.modelId) ?? null,
      operation: ended.runtime?.operation ?? null,
      effort: ended.runtime?.effort ?? null,
      maxOutputTokens: ended.runtime?.maxOutputTokens ?? null,
      providerRetries: ended.runtime?.providerRetries ?? null,
      timeoutSeconds: ended.runtime?.timeoutSeconds ?? null,
      promptVersion: ended.runtime?.promptVersion ?? null,
      attempts: ended.runtime?.attempts ?? [],
      skills: (ended.runtime?.skills ?? []).map(({ name, version, reason }) => ({ name, version, reason })),
      skillsOutcome: ended.runtime?.skillsOutcome ?? null,
      skillsUsed: ended.runtime?.skillsUsed ?? null,
    };
    evidence.serverMs = { sandboxReady: ended.sandboxReadyMs, firstOutput: ended.firstOutputMs, active: ended.activeMs, waitingForAnswers: ended.waitingMs };
    evidence.sandbox = { created: ended.sandboxCreated, pooled: ended.sandboxPooled ?? null };
    evidence.tokens = { input: ended.inputTokens, output: ended.outputTokens, cacheRead: ended.cacheReadTokens, cacheWrite: ended.cacheWriteTokens };
    evidence.money = { estimatedMicroUsd: ended.usageCostMicroUsd, chargedMicroUsd: ended.chargedMicroUsd };
    await expect(sendButton(sent.target)).toBeVisible({ timeout: 30_000 });
    // The newest turn's line is the last one, once the page has read the turn list again.
    const line = usageLine(sent.target).last();
    try {
      if (ended.activeMs !== null) await expect(line).toContainText(`Active ${formatDuration(ended.activeMs)}`, { timeout: 20_000 });
      evidence.displayed = parseUsageLine(await line.innerText());
    } catch {
      evidence.displayed = null;
    }
    return ended;
  };

  /** Opens the Files tab with a fresh listing. */
  const openFiles = async (): Promise<void> => {
    await page.getByRole('tab', { name: 'Files' }).click();
    await page.getByRole('button', { name: 'Refresh files' }).click();
  };

  /** A text file of the chat's workspace, read the way the file viewer reads it. */
  const fileContent = async (target: Page, chatId: string, path: string): Promise<string> =>
    (await getJson<WorkspaceFile>(target, `/api/chats/${chatId}/files/content?path=${encodeURIComponent(path)}`)).content ?? '';

  /** One chat's turns added up by the control center, with its three money figures apart. */
  const chatFigures = async (chatId: string): Promise<ChatUsage | undefined> => {
    for (let offset = 0; offset < 500; offset += 100) {
      const listed = await getJson<ChatUsagePage>(adminPage(), `/api/admin/usage/chats?limit=100&offset=${offset}`);
      const found = listed.chats.find((chat) => chat.chatId === chatId);
      if (found !== undefined || listed.chats.length < 100) return found;
    }
    return undefined;
  };
  const keepChatMoney = async (label: string): Promise<void> => {
    const chat = chats.get(label);
    if (chat === undefined || session.admin === undefined) return;
    const found = await chatFigures(chat.id).catch(() => undefined);
    if (found === undefined) return;
    chatMoney[label] = {
      turns: found.turns,
      estimatedMicroUsd: found.usageCostMicroUsd,
      reportedByAgentMicroUsd: found.reportedCostMicroUsd,
      chargedMicroUsd: found.chargedMicroUsd,
      tokens: { input: found.inputTokens, output: found.outputTokens, cacheRead: found.cacheReadTokens, cacheWrite: found.cacheWriteTokens },
    };
  };
  /** Deletes a chat through the API and says whether it is gone. */
  const deleted = async (chat: ChatRef): Promise<boolean> => {
    const status = await chat.target.request.delete(`/api/chats/${chat.id}`).then((response) => response.status(), () => 0);
    return status === 404 || (status >= 200 && status < 300);
  };
  /** Deletes a chat only one scenario uses, which removes its sandbox, after keeping what the control center counted for it. */
  const dropChat = async (label: string): Promise<void> => {
    const chat = chats.get(label);
    if (chat === undefined) return;
    await keepChatMoney(label);
    if (chat.target === page && page.url().endsWith(`/c/${chat.id}`)) await page.goto('/');
    // A chat that could not be deleted stays listed, and is tried again when the run ends.
    if (await deleted(chat)) chats.delete(label);
  };

  /* The pieces several scenarios share. */

  /** A first turn in which the agent runs one shell command that prints a random value and keeps a copy of it in the workspace. */
  const toolTurn = async (id: string, label: string, pair: Pair, m: Measurements): Promise<{ sent: Sent; token: string; ended: TurnRow }> => {
    const prompt = LIVE
      ? `Run exactly this shell command once: ${TOKEN_COMMAND}\nDo not repeat what it prints. Reply with only the word: done`
      : `${run(TOKEN_COMMAND)} Run it.`;
    const sent = await send(id, label, pair, prompt);
    const ended = await finish(sent);
    expect(ended.status, 'the turn with the tool call').toBe('completed');
    m['toolCallsDone'] = await toolCalls(sent.answer).filter({ hasText: 'Done' }).count();
    expect(m['toolCallsDone'], 'tool calls shown as done').toBeGreaterThan(0);
    if (!LIVE) await expect(sent.answer).toContainText(RUN_DONE);
    await openFiles();
    await expect(page.getByRole('button', { name: 'token.txt', exact: true })).toBeVisible();
    const token = (await fileContent(page, sent.chatId, 'token.txt')).trim();
    expect(token, 'the value the command wrote to token.txt').toMatch(/^[0-9a-f]{8}$/);
    await page.getByRole('button', { name: 'token.txt', exact: true }).click();
    await expect(page.getByRole('region', { name: 'File token.txt' })).toContainText(token);
    m['valueAlsoInTheVisibleAnswer'] = (await answerText(sent.answer)).includes(token);
    return { sent, token, ended };
  };

  /** A follow-up that can only be answered from the agent's own session: the value was in a tool result, which the application's transcript leaves out. */
  const recallTurn = async (id: string, label: string, pair: Pair, token: string, m: Measurements): Promise<string> => {
    const sent = await send(id, label, pair, LIVE ? 'You may repeat the output of that command now. Without using any tool: what exactly did it print? Reply with that text only.' : 'And again.');
    const ended = await finish(sent);
    expect(ended.status, 'the follow-up').toBe('completed');
    m['followUpOnTheSameSandbox'] = ended.sandboxCreated !== true;
    m['toolCallsInTheFollowUp'] = await toolCalls(sent.answer).count();
    expect(ended.sandboxCreated, 'the follow-up was given a new sandbox').not.toBe(true);
    if (!LIVE) {
      // The stand-in gives this text to a message without a command only when the request still carries the first turn's command and its result.
      decide(m, 'the stand-in answered the follow-up as it does only when the request carries the first turn\u2019s command and its tool result, which is the agent\u2019s own session history', (await answerText(sent.answer)).includes(RUN_DONE), clean(await answerText(sent.answer)));
      return 'dry: the request of the follow-up carried the first turn\u2019s tool result. Recalling the value in words needs a model';
    }
    if (m['toolCallsInTheFollowUp'] !== 0) throw new Inconclusive('the agent used a tool in the follow-up, so its answer may have come from the file and not from its session');
    const answer = await answerText(sent.answer);
    m['followUpAnswer'] = clean(answer).slice(0, 200);
    const recalled = answer.toLowerCase().includes(token);
    decide(m, 'the follow-up, without a tool call, gave back the value the first turn\u2019s command printed', recalled);
    m['provesTheSameAgentSession'] = m['valueAlsoInTheVisibleAnswer'] !== true;
    return m['valueAlsoInTheVisibleAnswer'] === true
      ? 'the value was also in the first visible answer, so this shows that the conversation was kept, not which session answered'
      : 'the value was only in the first turn\u2019s tool result, which the transcript given to a new session leaves out: the same agent session answered';
  };

  /** A picture made for this run, attached; the answer has to contain the number in it. */
  const imageTurn = async (id: string, label: string, pair: Pair, m: Measurements): Promise<string> => {
    await page.goto(chats.has(label) ? `/c/${chats.get(label)?.id ?? ''}` : '/');
    const picture = await drawPicture(page);
    const sent = await send(id, label, pair, LIVE ? 'A picture is attached. Which number does it show, and what colour is the circle next to it? Reply in one short sentence and do not use any tool.' : 'Look at the picture.', [
      { name: 'picture.png', mimeType: 'image/png', buffer: picture.buffer },
    ]);
    const ended = await finish(sent);
    expect(ended.status).toBe('completed');
    const image = conversation(page).locator('.is-user').last().getByRole('img', { name: 'picture.png' });
    await expect(image).toBeVisible();
    await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(picture.width);
    m['picture'] = { bytes: picture.buffer.byteLength, number: picture.number, colour: picture.colour, madeBy: 'a canvas in the test page: a filled circle and four random digits' };
    if (!LIVE) throw new DryNotApplicable('a script cannot read a picture. The mechanics ran: the picture was drawn, attached, shown in the message, and the turn completed');
    const answer = (await answerText(sent.answer)).toLowerCase();
    m['colourNamed'] = answer.includes(picture.colour);
    decide(m, 'the answer contains the four digits drawn for this run', answer.replace(/[\s,.]/g, '').includes(picture.number), clean(answer));
    return m['colourNamed'] === true ? 'number and colour both named' : 'number named; the colour was not named as drawn';
  };

  /** The agent asks, the form is answered, the turn goes on. */
  const questionTurn = async (id: string, label: string, pair: Pair, m: Measurements): Promise<string> => {
    const prompt = LIVE
      ? `Before anything else, use your ${pair.agentId === 'claude-code' ? 'AskUserQuestion' : 'question'} tool to ask me one multiple-choice question, "Which colour?", with the options Blue and Green. After I answer, reply with only the colour I chose.`
      : `${ASK} Pick a colour.`;
    const sent = await send(id, label, pair, prompt);
    const asked = await turnRecord(sent, (status) => status === 'awaiting_answer' || ENDED.has(status));
    if (asked.status !== 'awaiting_answer') {
      await finish(sent);
      throw new Inconclusive(`the turn ended (${asked.status}) without a question reaching the application, so the question form was not exercised`);
    }
    const question = page.getByRole('form', { name: 'Agent question' });
    await expect(question).toBeVisible();
    if (!LIVE) await expect(question).toContainText('Which colour should the button be?');
    await evidenceShot(page, `agent-question-${pair.agentId}`);
    const option = question.getByRole('radio').or(question.getByRole('checkbox')).first();
    // A model may ask without offering choices; the form then has only a text field.
    if ((await option.count()) > 0) await option.check();
    else await question.getByRole('textbox').first().fill('Blue');
    await question.getByRole('button', { name: 'Answer', exact: true }).click();
    const ended = await finish(sent);
    m['waitedForAnswerMs'] = ended.waitingMs;
    expect(ended.status).toBe('completed');
    await expect(conversation(page).getByRole('form', { name: 'Agent question' })).toHaveCount(0);
    if (!LIVE) await expect(sent.answer).toContainText('Thanks, noted.');
    decide(m, 'the question was shown as a form, answered in the page, and the turn completed with text after the answer', (await answerText(sent.answer)).trim().length > 0);
    return `${pair.agent} with ${pair.model}`;
  };

  /** Changes the agent and model of the open chat with its own pickers, and returns what the page said about it. */
  const switchTo = async (pair: Pair): Promise<string[]> => {
    const said: string[] = [];
    const notice = page.locator('[data-slot=agent-switch-note]');
    const changed = (): Promise<unknown> => page.waitForResponse((response) => response.request().method() === 'PATCH' && /\/api\/chats\/[0-9a-f-]{36}$/.test(response.url()));
    const agent = page.getByRole('combobox', { name: 'Agent' });
    const model = page.getByRole('combobox', { name: 'Model' });
    await expect(agent).toBeEnabled();
    if (!(await agent.innerText()).includes(pair.agent)) {
      await agent.click();
      await Promise.all([changed(), page.getByRole('option', { name: pair.agent, exact: true }).click()]);
      await expect(agent).toContainText(pair.agent);
      said.push(clean(await notice.innerText()));
    }
    if (!(await model.innerText()).includes(pair.model)) {
      await model.click();
      await Promise.all([changed(), page.getByRole('option', { name: new RegExp(`^${escapeRegExp(pair.model)}`) }).click()]);
      await expect(model).toContainText(pair.model);
      said.push(clean(await notice.innerText()));
    }
    await expect(notice).toHaveRole('status');
    return said;
  };

  const keepsake = { word: `PLUM-${digits()}`, passphrase: `QUARTZ-${digits()}` };
  /** The chat the two switch scenarios work in: one turn of Claude Code that writes a file and says a passphrase. Made once per run. */
  const switchChat = async (id: string): Promise<void> => {
    if (chats.has('switch')) return;
    const prompt = LIVE
      ? `Create the file /workspace/keep.txt containing exactly ${keepsake.word} and nothing else. Then reply with exactly this sentence: The passphrase is ${keepsake.passphrase}.`
      : `${run(`printf '%s' '${keepsake.word}' > /workspace/keep.txt`)} The passphrase is ${keepsake.passphrase}.`;
    const sent = await send(id, 'switch', CLAUDE_CODE_HAIKU, prompt);
    expect((await finish(sent)).status, 'the turn before the switch').toBe('completed');
    expect((await fileContent(page, sent.chatId, 'keep.txt')).trim(), 'the file the first agent wrote').toBe(keepsake.word);
  };
  /** After a switch: the file is as it was, the turn ran on the new pair, and the new agent knows what was only said. */
  const afterSwitch = async (id: string, to: Pair, m: Measurements): Promise<string> => {
    m['pageSaid'] = await switchTo(to);
    const sent = await send(id, 'switch', to, LIVE ? 'Without using any tool: what is the passphrase from earlier in this conversation? Reply with the passphrase only.' : 'What was the passphrase?');
    const ended = await finish(sent);
    expect(ended.status, 'the turn after the switch').toBe('completed');
    expect([ended.agentId, ended.modelId], 'the agent and model that answered').toEqual([to.agentId, to.modelId]);
    m['newSandboxForTheNewAgent'] = ended.sandboxCreated;
    m['toolCallsAfterTheSwitch'] = await toolCalls(sent.answer).count();
    const kept = (await fileContent(page, sent.chatId, 'keep.txt')).trim();
    expect(kept, 'keep.txt after the switch').toBe(keepsake.word);
    await expect(usageLine(page).last()).toContainText(`${to.agent} \u00b7 ${to.model}`);
    if (!LIVE) {
      m['standInAnswered'] = clean(await answerText(sent.answer));
      decide(m, `the turn after the switch ran on ${to.agent} with ${to.model}, and keep.txt had the same content`, true);
      return 'dry: the file and the change of agent are shown. Whether the new agent knows the conversation needs a model';
    }
    decide(m, `the turn after the switch ran on ${to.agent} with ${to.model}, keep.txt had the same content, and the answer gave the passphrase that only the conversation held`, (await answerText(sent.answer)).toUpperCase().includes(keepsake.passphrase));
    return '';
  };

  /** Starts a playground run with the pair, in the control center, and makes it the chat under the label. */
  const startPlayground = async (label: string, pair: Pair): Promise<void> => {
    const control = adminPage();
    await openAdminScreen(control, 'Playground');
    const again = control.getByRole('button', { name: 'New run' });
    if (await again.isVisible()) await again.click();
    await control.getByRole('combobox', { name: 'Agent' }).click();
    await control.getByRole('option', { name: pair.agent, exact: true }).click();
    await control.getByRole('combobox', { name: 'Model' }).click();
    await control.getByRole('option', { name: new RegExp(`^${escapeRegExp(pair.model)}`) }).click();
    const [created] = await Promise.all([
      control.waitForResponse((response) => response.url().endsWith('/api/admin/playground') && response.request().method() === 'POST'),
      control.getByRole('button', { name: 'Start run' }).click(),
    ]);
    if (!created.ok()) throw new Error(`The playground run was not started (${created.status()}).`);
    chats.set(label, { id: ((await created.json()) as { id: string }).id, pair, turns: 0, target: control });
    await expect(composer(control)).toBeVisible();
  };

  /** The playground's route as it was found, put back when the scenario ends. */
  const borrowPlaygroundRoute = async (): Promise<Route> => {
    const control = adminPage();
    const found = (await getJson<RoutingView>(control, '/api/admin/routing')).routes.playground;
    undo.push({ what: 'the route of Playground turn may be left changed (Model Routing)', scope: 'scenario', put: () => change(control, 'put', '/api/admin/routing/routes/playground', found) });
    return found;
  };

  /** Sets the effort of playground turns on the Model Routing screen, as an administrator does. */
  const setPlaygroundEffort = async (level: string): Promise<void> => {
    const control = adminPage();
    await openAdminScreen(control, 'Model Routing');
    const route = region(control, 'Playground turn');
    await route.getByRole('combobox', { name: 'Effort' }).click();
    await control.getByRole('option', { name: level }).click();
    await route.getByRole('button', { name: 'Save route for Playground turn' }).click();
    await expect.poll(async () => (await getJson<RoutingView>(control, '/api/admin/routing')).routes.playground.effort, { message: 'the saved effort of Playground turn' }).toBe(level);
  };

  interface EffortRun {
    level: string;
    pair: Pair;
    effective: string | null;
    reasoningParts: number;
    reasoningAboveText: boolean | null;
    outputTokens: number | null;
    activeMs: number | null;
    correct: boolean | null;
  }
  const effortRuns = new Map<string, EffortRun>();
  /** One playground run at an effort level, with the same prompt every time. Kept, so that a later scenario of the same run does not pay for it again. Its chat is deleted when the run ends: Compare runs lists only chats that still exist. */
  const effortRun = async (id: string, level: string): Promise<EffortRun> => {
    const done = effortRuns.get(level);
    if (done !== undefined) return done;
    const pair = prefer(CLAUDE_CODE_HAIKU, CODEX_MINI);
    const control = adminPage();
    await setPlaygroundEffort(level);
    const label = `playground-${level}`;
    await startPlayground(label, pair);
    // The scripted provider's only answer with a reasoning part is its build script.
    const sent = await send(id, label, pair, LIVE ? SUM.prompt : `${BUILD} Build me a page.`, [], { operation: 'playground', effort: level });
    const ended = await finish(sent);
    expect(ended.status, `the run at effort ${level}`).toBe('completed');
    expect(ended.runtime?.operation, 'the kind of turn').toBe('playground');
    await expect(usageLine(control).last()).toContainText(`Effort ${level}`);
    const parts = await reasoning(sent.answer).count();
    const [above, text] = parts === 0 ? [null, null] : await Promise.all([reasoning(sent.answer).first().boundingBox(), sent.answer.locator('.size-full').first().boundingBox()]);
    const result: EffortRun = {
      level,
      pair,
      effective: ended.runtime?.effort ?? null,
      reasoningParts: parts,
      reasoningAboveText: above === null || text === null ? null : above.y <= text.y,
      outputTokens: ended.outputTokens,
      activeMs: ended.activeMs,
      correct: LIVE ? (await answerText(sent.answer)).replace(/[\s,]/g, '').includes(SUM.answer) : null,
    };
    effortRuns.set(level, result);
    return result;
  };

  /** The pair a fallback scenario asks for and never runs, and the pair that answers: another provider's when both are in the run. */
  const fallbackPairs = (): { requested: Pair; fallback: Pair; crossProvider: boolean } => {
    if (ENABLED.has('anthropic') && ENABLED.has('openai')) return { requested: CLAUDE_CODE_SONNET, fallback: OPENCODE_MINI, crossProvider: true };
    return ENABLED.has('anthropic') ? { requested: CLAUDE_CODE_SONNET, fallback: CLAUDE_CODE_HAIKU, crossProvider: false } : { requested: OPENCODE_GPT, fallback: OPENCODE_MINI, crossProvider: false };
  };
  /** A pair is switched off for a scenario only if it was found on, so that switching it on again is how it was. */
  const expectSwitchedOn = async (pair: Pair): Promise<void> => {
    const { models } = await getJson<CatalogView>(adminPage(), '/api/admin/catalog');
    if (models.find((model) => model.id === pair.modelId)?.agents.find((agent) => agent.agentId === pair.agentId)?.enabled !== true) {
      throw new NotRun(`${pair.agent} with ${pair.model} is already switched off in Agents & Models, and this scenario needs it switched on at the start`);
    }
  };
  const withFallback = async (route: Route, fallback: Pair): Promise<void> => {
    await change(adminPage(), 'put', '/api/admin/routing/routes/playground', {
      ...route,
      enabled: true,
      fallbacks: [{ agentId: fallback.agentId, modelId: fallback.modelId }],
      maxFallbacks: Math.max(route.maxFallbacks, 1),
      // The agent's own repeats cannot be set for every agent, and with a fallback the host decides about another try.
      providerRetries: null,
      maxOutputTokens: null,
      allowedProviders: [...PROVIDER_IDS],
      allowedAgents: ['claude-code', 'opencode', 'codex'],
    });
  };

  const SCENARIOS: Spec[] = [
    ...PROVIDER_IDS.map((provider): Spec => ({
      id: `provider-test-${provider}`,
      name: `Providers screen: connection test and model discovery (${provider})`,
      turns: plan(0, 0),
      needs: [provider],
      body: async (m) => {
        const control = adminPage();
        const status = async (): Promise<ProvidersView['providers'][number]> => {
          const found = (await getJson<ProvidersView>(control, '/api/admin/providers')).providers.find((candidate) => candidate.id === provider);
          if (found === undefined) throw new Error(`The Providers screen does not list ${provider}.`);
          return found;
        };
        await control.getByRole('navigation', { name: 'Control Center' }).getByRole('link', { name: 'Providers & API Keys' }).click();
        await expect(control.getByRole('heading', { level: 1, name: 'Providers & API Keys' })).toBeVisible();
        const { label, lastTest, discovery } = await status();
        const card = region(control, label);
        await card.getByRole('button', { name: `Test connection to ${label}` }).click();
        await expect.poll(async () => (await status()).lastTest?.at, { message: 'the time of the last connection test' }).not.toBe(lastTest?.at);
        const tested = await status();
        m['connectionTest'] = tested.lastTest?.result ?? null;
        m['credentialSource'] = tested.credential.source;
        m['shownOnThePage'] = clean(await card.locator('[data-slot=last-test]').innerText());
        if (tested.lastTest?.result !== 'ok') {
          // A key the provider refuses would fail every turn; none is sent to it in this run.
          usable.delete(provider);
          throw new Error(`The connection test answered ${tested.lastTest?.result ?? 'nothing'}, so no turn is sent to ${provider} in this run.`);
        }
        await card.getByRole('button', { name: `Discover models of ${label}` }).click();
        await expect.poll(async () => (await status()).discovery?.at, { message: 'the time of the last model discovery' }).not.toBe(discovery?.at);
        const read = (await status()).discovery;
        const cheapest = PAID_PAIRS.find((pair) => pair.provider === provider)?.modelId ?? '';
        m['discovery'] = read === null ? null : { catalogModelsThisKeyCanSee: read.visible, otherModelsListed: read.unknown.length, listWasLongerThanRead: read.truncated };
        m['modelOfThisRunListed'] = read?.visible.includes(cheapest) ?? null;
        m['billing'] =
          'Each of the two steps is one GET of the provider\u2019s list-models endpoint: no prompt and no tokens. Neither provider prices that request, so it is expected to be unbilled; this run cannot read an invoice, so that is not verified here.';
        decide(m, 'the connection test answered ok and model discovery read the list', read !== null);
        return m['modelOfThisRunListed'] === true ? `${cheapest} is listed for this key` : `WARNING: ${cheapest}, which this run uses, is not in the list this key can see`;
      },
    })),

    {
      id: 'hmr',
      name: 'Claude Code builds an app with a hot-reloading dev server; preview through the gateway; an edit updates the page without a navigation',
      turns: plan(2, 0),
      needs: ['anthropic'],
      body: async (m) => {
        const first = `MARIGOLD-${digits()}`;
        const second = `TULIP-${digits()}`;
        const files = {
          package: `{"name":"hmr-app","private":true,"type":"module","devDependencies":{"vite":"${VITE_VERSION}"}}`,
          html: '<!doctype html><html><head><title>hmr</title></head><body><h1 id="title"></h1><script type="module" src="/src/main.js"></script></body></html>',
          script: (text: string): string[] => [`document.querySelector('#title').textContent = '${text}';`, 'if (import.meta.hot) import.meta.hot.accept();'],
        };
        const serve = 'nohup node_modules/.bin/vite --host 0.0.0.0 --port 8080 --strictPort >/tmp/vite.log 2>&1 </dev/null &';
        const build = LIVE
          ? [
              'Do exactly these steps with your tools, in this order, and nothing else.',
              `1. Create /workspace/app/package.json with exactly this content: ${files.package}`,
              `2. Create /workspace/app/index.html with exactly this content: ${files.html}`,
              `3. Create /workspace/app/src/main.js with exactly these two lines:\n${files.script(first).join('\n')}`,
              '4. Run this command once and wait for it to finish: cd /workspace/app && npm install --no-audit --no-fund',
              `5. Run this command once: cd /workspace/app && ${serve}`,
              'Then reply with one short sentence.',
            ].join('\n')
          : `${run(
              [
                'mkdir -p /workspace/app/src && cd /workspace/app',
                `printf '%s' '${files.package}' > package.json`,
                `printf '%s\\n' '${files.html}' > index.html`,
                `printf '%s\\n' ${files.script(first).map((line) => `"${line}"`).join(' ')} > src/main.js`,
                `npm install --no-audit --no-fund >/tmp/npm.log 2>&1; ${serve}`,
              ].join(' && '),
            )} Build the app.`;
        const sockets: string[] = [];
        const onSocket = (socket: WebSocket): void => void sockets.push(socket.url());
        let navigations = 0;
        let frame: Frame | null | undefined;
        const onNavigated = (navigated: Frame): void => {
          if (navigated === frame) navigations += 1;
        };
        page.on('websocket', onSocket);
        try {
          const built = await send('hmr', 'hmr', CLAUDE_CODE_HAIKU, build);
          const ended = await finish(built, LIVE ? TURN_TIMEOUT : 240_000);
          expect(ended.status, 'the turn that builds the app').toBe('completed');
          m['devServer'] = `vite ${VITE_VERSION}, installed with npm through the package mirror, on port 8080`;
          m['toolCallsDone'] = await toolCalls(built.answer).filter({ hasText: 'Done' }).count();
          expect(m['toolCallsDone'], 'tool calls shown as done').toBeGreaterThan(0);

          await page.getByRole('tab', { name: 'Preview' }).click();
          const element = page.locator('iframe[title="Application preview"]');
          await expect(element).toBeVisible({ timeout: 120_000 });
          const heading = page.frameLocator('iframe[title="Application preview"]').locator('#title');
          await expect(heading, 'the heading of the generated app, in the preview frame').toHaveText(first, { timeout: 120_000 });
          const source = new URL((await element.getAttribute('src')) ?? '');
          const issued = new URL(((await change(page, 'post', `/api/chats/${built.chatId}/preview-session`)) as { url: string }).url);
          frame = await (await element.elementHandle()).contentFrame();
          if (frame === null) throw new Error('The preview frame has no document.');
          const inside = await frame.evaluate(() => window.location.origin);
          // The host name itself grants access for a few minutes, so only its shape is kept.
          m['previewOrigin'] = `${source.protocol}//${source.hostname.replace(/^[0-9a-f]{40}/, '<40 hex digits>')}:${source.port}`;
          m['appOrigin'] = new URL(page.url()).origin;
          expect(source.hostname, 'the frame\u2019s host is a capability host of the preview gateway').toMatch(/^[0-9a-f]{40}\.[a-z0-9.-]+$/);
          expect(source.origin, 'the frame is loaded from the address the server issued for this chat').toBe(issued.origin);
          expect(inside, 'the document in the frame has the gateway\u2019s origin').toBe(source.origin);
          expect(source.origin, 'the preview is not on the application\u2019s own origin').not.toBe(new URL(page.url()).origin);
          await evidenceShot(page, 'hmr-preview');

          const mark = crypto.randomUUID();
          await frame.evaluate((value) => {
            (window as unknown as Record<string, string>)['walkthroughMark'] = value;
          }, mark);
          page.on('framenavigated', onNavigated);
          const htmlBefore = await fileContent(page, built.chatId, 'app/index.html');
          const edit = LIVE
            ? `In /workspace/app/src/main.js replace ${first} with ${second}. Change nothing else, touch no other file and do not restart the server. Then reply with one short sentence.`
            : `${run(`sed -i 's/${first}/${second}/' /workspace/app/src/main.js`)} Change the text.`;
          // The Preview tab stays selected from here to the last check.
          const edited = await send('hmr', 'hmr', CLAUDE_CODE_HAIKU, edit);
          const updated = await expect(heading).toHaveText(second, { timeout: TURN_TIMEOUT }).then(() => true, () => false);
          const endedEdit = await finish(edited);
          expect(endedEdit.status, 'the follow-up that edits the text').toBe('completed');
          expect(endedEdit.sandboxCreated, 'the follow-up was given a new sandbox').not.toBe(true);
          const markAfter = await frame.evaluate(() => (window as unknown as Record<string, string | undefined>)['walkthroughMark']).catch(() => undefined);
          const scriptAfter = await fileContent(page, built.chatId, 'app/src/main.js');
          const htmlChanged = (await fileContent(page, built.chatId, 'app/index.html')) !== htmlBefore;
          m['frameNavigationsDuringTheEdit'] = navigations;
          m['sameDocumentAfterTheEdit'] = markAfter === mark;
          m['frameAddressUnchanged'] = (await element.getAttribute('src')) === source.href;
          m['hotReloadSocketThroughTheGateway'] = sockets.some((url) => new URL(url).host === source.host);
          if (!updated) {
            if (!scriptAfter.includes(second) && LIVE) throw new Inconclusive('the model did not make the edit in src/main.js, so there was nothing to hot-reload');
            throw new Error(scriptAfter.includes(second) ? 'The edit is in src/main.js, but the page in the preview did not change.' : 'The follow-up did not edit src/main.js.');
          }
          if (navigations > 0 || markAfter !== mark) {
            if (htmlChanged && LIVE) throw new Inconclusive('the model also edited index.html, which a dev server answers with a full reload, not a hot update');
            throw new Error(`The text changed, but the page in the preview was loaded again (${navigations} navigation(s) of the frame).`);
          }
          decide(
            m,
            `the heading in the preview frame changed from ${first} to ${second} after the follow-up edit, in the same document (no navigation of the frame, and a marker set in it before the edit was still there), on the preview gateway's capability origin`,
            true,
          );
          return `Claude Code with Claude Haiku 5.5; vite ${VITE_VERSION}`;
        } finally {
          page.off('websocket', onSocket);
          page.off('framenavigated', onNavigated);
          await dropChat('hmr');
        }
      },
    },

    {
      id: 'opencode-anthropic',
      name: 'OpenCode with an Anthropic model: a first turn with a tool call, and a follow-up on the same session',
      turns: plan(2, 0),
      needs: ['anthropic'],
      body: async (m) => {
        const { token } = await toolTurn('opencode-anthropic', 'opencode-anthropic', OPENCODE_HAIKU, m);
        return recallTurn('opencode-anthropic', 'opencode-anthropic', OPENCODE_HAIKU, token, m);
      },
    },

    {
      id: 'opencode-openai',
      name: 'OpenCode with an OpenAI model: a first turn with a tool call, and the file in the tree',
      turns: plan(0, 1),
      needs: ['openai'],
      body: async (m) => {
        await toolTurn('opencode-openai', 'opencode-openai', OPENCODE_MINI, m);
        decide(m, 'the turn completed with a tool call shown as done, and token.txt is in the file tree with the value the command printed', true);
        return 'OpenCode with GPT-5.4 mini';
      },
    },

    {
      id: 'codex-openai',
      name: 'Codex with an OpenAI model: a first turn with a tool call, a follow-up, and the model-metadata warning',
      turns: plan(0, 2),
      needs: ['openai'],
      body: async (m) => {
        const { sent, token } = await toolTurn('codex-openai', 'codex', CODEX_MINI, m);
        const said = await recallTurn('codex-openai', 'codex', CODEX_MINI, token, m);
        const stored = JSON.stringify((await getJson<OpenChat>(page, `/api/chats/${sent.chatId}`)).messages);
        const shown = /[^"\\]{0,80}model metadata[^"\\]{0,120}/i.exec(stored)?.[0];
        m['modelMetadataWarning'] = {
          shownByTheApplication: shown !== undefined,
          ...(shown === undefined ? {} : { text: clean(shown) }),
          whereToReadIt:
            'The application shows no agent diagnostics. The agent harness copies the warning to the stderr of the API process, so it is in the terminal that runs the API (pnpm dev), once for each Codex turn, as a line that starts with "[harness:codex:stderr] [harness:codex:warn] Model metadata for". No debug setting is needed. This run cannot read that terminal.',
        };
        await dropChat('codex');
        return said;
      },
    },

    {
      id: 'image-anthropic',
      name: 'A picture drawn for this run, read by an Anthropic model',
      turns: plan(1, 0),
      needs: ['anthropic'],
      body: (m) => imageTurn('image-anthropic', 'claude-code', CLAUDE_CODE_HAIKU, m),
    },
    {
      id: 'image-openai',
      name: 'A picture drawn for this run, read by an OpenAI model',
      turns: plan(0, 1),
      needs: ['openai'],
      body: (m) => imageTurn('image-openai', 'opencode-openai', OPENCODE_MINI, m),
    },

    {
      id: 'playground-effort',
      name: 'Playground: the same prompt at effort low and at effort high, set on the Model Routing screen',
      turns: ENABLED.has('anthropic') ? plan(2, 0) : plan(0, 2),
      body: async (m) => {
        await borrowPlaygroundRoute();
        const low = await effortRun('playground-effort', 'low');
        const high = await effortRun('playground-effort', 'high');
        m['requested'] = { operation: 'playground', pair: `${low.pair.agent} with ${low.pair.model}`, efforts: ['low', 'high'], prompt: LIVE ? 'the same arithmetic question both times' : 'the scripted build prompt both times' };
        m['runs'] = [low, high].map(({ level, effective, outputTokens, activeMs, reasoningParts, correct }) => ({ requestedEffort: level, effectiveEffort: effective, outputTokens, activeMs, reasoningParts, answerCorrect: correct }));
        const control = adminPage();
        await openAdminScreen(control, 'Playground');
        const listed = region(control, 'Compare runs').getByRole('row');
        await expect(listed.nth(2)).toBeVisible();
        m['rowsInCompareRuns'] = (await listed.count()) - 1;
        decide(m, 'both runs completed as playground turns, each turn\u2019s record and usage line carry the effort that was set (low, then high), and Compare runs lists them', low.effective === 'low' && high.effective === 'high', `${String(low.effective)}, ${String(high.effective)}`);
        return `${low.pair.agent} with ${low.pair.model}. Output tokens ${String(low.outputTokens)} at low, ${String(high.outputTokens)} at high`;
      },
    },

    {
      id: 'reasoning',
      name: 'Reasoning is shown where the model sends it (a turn at effort high)',
      turns: ENABLED.has('anthropic') ? plan(1, 0) : plan(0, 1),
      body: async (m) => {
        const reused = effortRuns.has('high');
        if (!reused) await borrowPlaygroundRoute();
        const high = await effortRun('reasoning', 'high');
        m['requested'] = { operation: 'playground', pair: `${high.pair.agent} with ${high.pair.model}`, effort: 'high' };
        m['effective'] = { effort: high.effective };
        m['reasoningParts'] = high.reasoningParts;
        m['turn'] = reused ? 'the run at effort high of playground-effort, in this same run: no further turn was paid for' : 'a playground run of its own';
        m['catalog'] = 'The catalog declares effort levels per agent (low, medium, high for all three) and has no flag for reasoning, so the cheapest model is used. Whether a model sends reasoning is its own decision.';
        if (high.reasoningParts === 0) throw new Inconclusive(`NOT OBSERVED: ${high.pair.model} sent no reasoning at effort high, so there was none to show`);
        decide(m, 'a reasoning part is shown in the answer, above its text', high.reasoningAboveText !== false);
        return `${high.pair.agent} with ${high.pair.model} at effort high`;
      },
    },

    {
      id: 'question-claude-code',
      name: 'Claude Code asks a question; it is answered inline and the turn continues',
      turns: plan(1, 0),
      needs: ['anthropic'],
      body: (m) => questionTurn('question-claude-code', 'claude-code', CLAUDE_CODE_HAIKU, m),
    },
    {
      id: 'question-opencode',
      name: 'OpenCode asks a question; it is answered inline and the turn continues',
      turns: ENABLED.has('anthropic') ? plan(1, 0) : plan(0, 1),
      body: (m) => {
        const pair = prefer(OPENCODE_HAIKU, OPENCODE_MINI);
        const adapter = adapterMentions('harness-opencode', 'askUserQuestions');
        m['adapter'] = adapter === undefined ? 'not readable from here' : `@ai-sdk/harness-opencode ${adapter.version} maps OpenCode's question tool to the application's question (${adapter.count} mentions of askUserQuestions)`;
        if (!LIVE && pair.provider === 'openai') throw new NotRun('the scripted provider asks a question only on the Anthropic protocol');
        return questionTurn('question-opencode', `opencode-${pair.provider}`, pair, m);
      },
    },
    {
      id: 'question-codex',
      name: 'Codex asks a question',
      turns: plan(0, 0),
      body: (m) => {
        const codex = adapterMentions('harness-codex', 'askUserQuestions');
        const others = ['harness-claude-code', 'harness-opencode'].map((adapter) => `${adapter} ${String(adapterMentions(adapter, 'askUserQuestions')?.count ?? '?')}`).join(', ');
        m['evidence'] = codex === undefined ? 'the adapter could not be read' : `@ai-sdk/harness-codex ${codex.version}: ${codex.count} mentions of askUserQuestions in its code (${others})`;
        if (codex === undefined) throw new NotRun('the pinned Codex adapter could not be read from apps/api/node_modules, so its capability is not known here');
        if (codex.count === 0) {
          throw new Unsupported(
            `the pinned Codex adapter (@ai-sdk/harness-codex ${codex.version}) has no question tool: its code never mentions askUserQuestions, the tool the application answers (${others}). No turn was sent`,
          );
        }
        throw new NotRun('the pinned Codex adapter now mentions the question tool; this scenario has not been written for it');
      },
    },

    {
      id: 'switch-agent',
      name: 'Agent switch inside a chat: Claude Code to OpenCode, same provider',
      turns: plan(2, 0),
      needs: ['anthropic'],
      body: async (m) => {
        await switchChat('switch-agent');
        return afterSwitch('switch-agent', OPENCODE_HAIKU, m);
      },
    },
    {
      id: 'switch-provider',
      name: 'Model switch inside a chat across providers: Anthropic to OpenAI',
      // The first turn is paid here only when switch-agent did not make the chat in this run.
      turns: ONLY !== undefined && !ONLY.has('switch-agent') ? plan(1, 1) : plan(0, 1),
      needs: ['anthropic', 'openai'],
      body: async (m) => {
        await switchChat('switch-provider');
        try {
          return await afterSwitch('switch-provider', OPENCODE_MINI, m);
        } finally {
          await dropChat('switch');
        }
      },
    },

    {
      id: 'fallback-presend',
      name: 'Fallback before anything is sent: the requested pair is switched off in Agents & Models and the route\u2019s fallback answers',
      turns: ENABLED.has('openai') ? plan(0, 1) : plan(1, 0),
      body: async (m) => {
        const control = adminPage();
        const { requested, fallback, crossProvider } = fallbackPairs();
        m['requested'] = `${requested.agent} with ${requested.model} (${requested.provider})`;
        m['fallback'] = `${fallback.agent} with ${fallback.model} (${fallback.provider})`;
        m['crossProvider'] = crossProvider;
        m['howTheFailureIsCaused'] =
          'An administrator switches the requested pair off in Agents & Models after the run was started. Admission then passes it over as "disabled" before a sandbox or a request exists, so the provider of the requested pair is sent nothing and nothing is billed for it.';
        await expectSwitchedOn(requested);
        const route = await borrowPlaygroundRoute();
        undo.push({
          what: `${requested.agent} with ${requested.model} may be left SWITCHED OFF (Agents & Models)`,
          scope: 'scenario',
          put: () => change(control, 'put', '/api/admin/access', { agentId: requested.agentId, modelId: requested.modelId, enabled: true }),
        });
        await withFallback(route, fallback);
        await startPlayground('fallback', requested);
        // A second window of the same administrator: leaving the Playground screen would end the run.
        const second = await control.context().newPage();
        try {
          await second.goto('/admin');
          await openAdminScreen(second, 'Agents & Models');
          const toggle = second.getByRole('switch', { name: `${requested.model} with ${requested.agent}` });
          await expect(toggle).toBeChecked();
          await toggle.click();
          await expect(second.getByText(`${requested.agent} \u00b7 ${requested.model} is no longer offered.`)).toBeVisible();
        } finally {
          await second.close();
        }
        const sent = await send('fallback-presend', 'fallback', fallback, LIVE ? 'Reply with one short sentence that says hello. Do not use any tool.' : 'Say hello.', [], { operation: 'playground', requestedPair: `${requested.agentId}/${requested.modelId}` });
        const ended = await finish(sent);
        const attempts = ended.runtime?.attempts ?? [];
        m['attempts'] = attempts;
        m['usageLine'] = sent.evidence.displayed?.answeredBy ?? null;
        expect(ended.status, 'the turn').toBe('completed');
        expect([ended.agentId, ended.modelId], 'the pair that answered').toEqual([fallback.agentId, fallback.modelId]);
        expect(ended.requestedModelId, 'the model the turn was asked for').toBe(requested.modelId);
        expect(attempts.filter((attempt) => attempt.result === 'failed'), 'attempts that reached a provider and failed').toEqual([]);
        await expect(usageLine(control).last()).toContainText(`Answered by ${fallback.agent} with ${fallback.model} because ${requested.agent} with ${requested.model} could not be used`);
        await dropChat('fallback');
        // Put back here as well as by the undo list, so the record can say that it was.
        await undoChanges('scenario');
        const catalog = await getJson<CatalogView>(control, '/api/admin/catalog');
        m['restored'] = {
          pairOfferedAgain: catalog.models.find((model) => model.id === requested.modelId)?.agents.find((agent) => agent.agentId === requested.agentId)?.enabled === true,
          routeAsFound: JSON.stringify((await getJson<RoutingView>(control, '/api/admin/routing')).routes.playground) === JSON.stringify(route),
        };
        decide(
          m,
          `the turn's record lists ${requested.agentId}/${requested.modelId} as skipped with reason "disabled" (never sent), no attempt failed at a provider, and ${fallback.agentId}/${fallback.modelId} answered`,
          attempts[0]?.result === 'skipped' && attempts[0].reason === 'disabled' && attempts[0].modelId === requested.modelId,
          JSON.stringify(attempts),
        );
        return crossProvider ? 'across providers' : `within ${fallback.provider} only: the other provider is not in this run, so a fallback across providers was not shown`;
      },
    },
    {
      id: 'fallback-after-outage',
      name: 'Fallback after the provider answered the requested model with an outage',
      turns: plan(0, 0),
      body: async (m) => {
        if (LIVE) {
          throw new NotRunLive(
            'an outage of a real provider cannot be staged: it would need a paid request that fails on purpose, or a fault put into the network path of the provider credential. It is run with the scripted outage in dry mode and in routing-skills.e2e.ts',
          );
        }
        const control = adminPage();
        const { requested, fallback } = fallbackPairs();
        if (requested.provider !== 'anthropic') throw new NotRun('the scripted outage is shown with the Anthropic stand-in');
        const route = await borrowPlaygroundRoute();
        undo.push({
          what: 'the outage count of the requested model may be left above 0 (Model Routing, Model availability)',
          scope: 'scenario',
          put: () => change(control, 'post', '/api/admin/routing/availability/reset', { key: `${requested.provider}/${requested.modelId}` }),
        });
        await withFallback(route, fallback);
        await startPlayground('outage', requested);
        const sent = await send('fallback-after-outage', 'outage', fallback, `${DOWN}:${requested.modelId} Say hello.`, [], { operation: 'playground', requestedPair: `${requested.agentId}/${requested.modelId}` });
        const ended = await finish(sent);
        const attempts = ended.runtime?.attempts ?? [];
        m['attempts'] = attempts;
        expect(ended.status).toBe('completed');
        await expect(sent.answer).toContainText(REPLY);
        await expect(usageLine(control).last()).toContainText('could not be used (provider answered with an outage)');
        await dropChat('outage');
        decide(m, `the requested model's attempt is recorded as failed with the provider's status, and ${fallback.agentId}/${fallback.modelId} answered`, attempts[0]?.result === 'failed' && attempts[0].providerStatus === 503 && ended.modelId === fallback.modelId, JSON.stringify(attempts));
        return 'scripted outage (status 503) of the requested model only';
      },
    },

    {
      id: 'skill',
      name: 'Runtime skill: a turn whose message matches the rule of the skill in use',
      turns: ENABLED.has('anthropic') ? plan(1, 0) : plan(0, 1),
      body: async (m) => {
        const control = adminPage();
        if (!LIVE) {
          // A fixture of the dry run only. On the owner's application the scenario takes whatever skill is in use and activates nothing.
          const name = 'walkthrough-notes';
          const skillMd = `---\nname: ${name}\ndescription: Notes for the dry walk-through.\n---\n# Notes\n\nRule: walkthrough-rule-7c1e.\n`;
          const { version } = (await change(control, 'post', '/api/admin/skills/import', { skillMd, files: [], note: 'Dry walk-through fixture' })) as { version: number };
          undo.push({ what: `the fixture skill ${name} may be left enabled (Skills)`, scope: 'scenario', put: () => change(control, 'put', `/api/admin/skills/${name}`, { enabled: false }) });
          await change(control, 'put', `/api/admin/skills/${name}/active`, { version });
          const category = (await getJson<SkillsView>(control, '/api/admin/skills')).categories.find((candidate) => candidate.keywords.length > 0);
          await change(control, 'put', `/api/admin/skills/${name}`, { agents: ['claude-code', 'opencode', 'codex'], alwaysOn: category === undefined, categories: category === undefined ? [] : [category.id], enabled: true });
        }
        const view = await getJson<SkillsView>(control, '/api/admin/skills');
        const candidates: Pair[] = [CLAUDE_CODE_HAIKU, prefer(OPENCODE_HAIKU, OPENCODE_MINI), CODEX_MINI].filter((pair) => ENABLED.has(pair.provider));
        const inUse = view.skills.filter((skill) => skill.enabled && skill.activeVersion !== null);
        const skill = inUse.find((candidate) => candidates.some((pair) => candidate.agents.includes(pair.agentId)));
        if (skill === undefined) throw new NotRun(inUse.length === 0 ? 'no skill is in use on this application, and this scenario activates none' : 'no skill in use is given to an agent of this run');
        const pair = candidates.find((candidate) => skill.agents.includes(candidate.agentId)) ?? CLAUDE_CODE_HAIKU;
        const keyword = skill.alwaysOn ? undefined : view.categories.find((category) => skill.categories.includes(category.id) && category.keywords.length > 0)?.keywords[0];
        if (!skill.alwaysOn && keyword === undefined) throw new NotRun(`the skill ${skill.name} is neither given on every turn nor in a category that has a keyword`);
        const command = `ls ~/.claude/skills/${skill.name} ~/.agents/skills/${skill.name} 2>/dev/null`;
        const topic = keyword === undefined ? '' : `This is about ${keyword}. `;
        const prompt = LIVE ? `${topic}Run exactly this shell command once: ${command}\nThen reply with one short sentence that says how many entries it listed.` : `${topic}${run(command)} List it.`;
        m['skill'] = { name: skill.name, version: skill.activeVersion, rule: skill.alwaysOn ? 'given on every turn' : `category keyword "${String(keyword)}"`, agents: skill.agents };
        // What the rules would give this message, asked of the application without a model.
        const resolved = (await change(control, 'post', '/api/admin/skills/resolve', { agentId: pair.agentId, prompt })) as { skills: Array<{ name: string; version: number; reason: string }> };
        m['rulesPreview'] = resolved.skills;
        if (!resolved.skills.some((given) => given.name === skill.name)) throw new NotRun(`the rules do not give ${skill.name} to this message, so no turn was sent`);
        const sent = await send('skill', `skill-${pair.agentId}`, pair, prompt);
        const ended = await finish(sent);
        expect(ended.status).toBe('completed');
        const runtime = ended.runtime;
        m['provisioned'] = (runtime?.skills ?? []).map(({ name, version, reason }) => ({ name, version, reason }));
        m['outcome'] = runtime?.skillsOutcome ?? null;
        m['seenInUseByAToolCall'] = runtime?.skillsUsed ?? null;
        m['usageLine'] = sent.evidence.displayed?.skills ?? null;
        m['meaning'] = 'Provisioned: the files were written into the sandbox before the agent started. Seen in use: a tool call of the turn named the skill\u2019s directory. A skill the model only followed from its context leaves no such trace.';
        await dropChat(`skill-${pair.agentId}`);
        decide(
          m,
          `the turn's record lists ${skill.name} version ${String(skill.activeVersion)} with the outcome "provisioned"`,
          runtime?.skillsOutcome === 'provisioned' && runtime.skills.some((given) => given.name === skill.name && given.version === skill.activeVersion),
          JSON.stringify(runtime?.skills ?? []),
        );
        return `${pair.agent} with ${pair.model}; seen in use: ${(runtime?.skillsUsed ?? []).join(', ') || 'none'}`;
      },
    },

    /* Kept from the earlier walk-through. */

    {
      id: 'attach-text',
      name: 'A text file attached to a message',
      turns: plan(1, 0),
      needs: ['anthropic'],
      extra: true,
      body: async (m) => {
        const sent = await send('attach-text', 'claude-code', CLAUDE_CODE_HAIKU, LIVE ? 'A file is attached. Reply with the exact text inside notes.txt and nothing else.' : 'Read my notes.', [
          { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from(NOTE_TEXT) },
        ]);
        const ended = await finish(sent);
        expect(ended.status).toBe('completed');
        await expect(conversation(page).locator('.is-user').last()).toContainText('notes.txt');
        await openFiles();
        const folder = page.getByRole('button', { name: '.attachments', exact: true });
        await expect(folder).toBeVisible();
        if ((await folder.getAttribute('aria-expanded')) !== 'true') await folder.click();
        await page.getByRole('button', { name: /notes\.txt$/ }).last().click();
        await expect(page.getByRole('region', { name: /File \.attachments\// })).toContainText(NOTE_TEXT);
        // Whether a model read the file is its behaviour; the file being there is the application's.
        if (LIVE) m['agentQuotedTheFile'] = (await answerText(sent.answer)).toLowerCase().includes('heron');
        decide(m, 'the message shows the file, and the file is in the workspace with its text', true);
        return '';
      },
    },

    {
      id: 'refresh',
      name: 'Refresh while the answer streams',
      turns: plan(1, 0),
      needs: ['anthropic'],
      extra: true,
      body: async (m) => {
        const sent = await send('refresh', 'claude-code', CLAUDE_CODE_HAIKU, LIVE ? `Without using any tool, count from 1 to ${COUNT_TO}, one number per line, digits only, and write nothing else.` : `${SLOW} Take your time.`);
        await firstText(sent);
        await page.reload();
        // What the reloaded page shows while the turn still runs: the replayed and resumed stream itself.
        const resumed = { done: false, text: '' };
        const following = (async () => {
          while (!resumed.done) {
            if (await stopButton(page).isVisible()) {
              const text = await answerText(sent.answer).catch(() => '');
              if (text.trim() !== '' && (await stopButton(page).isVisible())) resumed.text = text;
            }
            await page.waitForTimeout(300);
          }
        })();
        let ended: TurnRow;
        try {
          ended = await finish(sent);
        } finally {
          resumed.done = true;
          await following;
        }
        const squash = (text: string): string => text.replace(/\s+/g, ' ').trim();
        const text = squash(await answerText(sent.answer));
        m['charactersSeenWhileResumed'] = squash(resumed.text).length;
        m['charactersInTheEnd'] = text.length;
        if (resumed.text === '') {
          if (LIVE) throw new Inconclusive('the answer had finished by the time the page was loaded again, so the refresh was not mid-stream');
          throw new Error('The page did not show the running turn after the reload.');
        }
        expect(ended.status).toBe('completed');
        if (LIVE) {
          const numbers = (text.match(/\d+/g) ?? []).map(Number);
          m['numbersShown'] = numbers.length;
          // A model may add words of its own, so this is recorded and not judged.
          m['firstNumberOutOfOrderAt'] = numbers.findIndex((value, index) => index > 0 && value <= (numbers[index - 1] ?? 0));
        } else {
          expect(text.split(REPLY).length - 1).toBe(40);
        }
        // Text repeated by the replay would be on the resumed page and not in the stored answer.
        decide(m, 'the stored answer begins with what the page showed after the reload, while the turn was still running', text.startsWith(squash(resumed.text)));
        return '';
      },
    },

    {
      id: 'stop',
      name: 'Stop keeps the partial answer',
      turns: plan(1, 0),
      needs: ['anthropic'],
      extra: true,
      body: async (m) => {
        const sent = await send('stop', 'claude-code', CLAUDE_CODE_HAIKU, LIVE ? `Without using any tool, count from 1 to ${COUNT_TO}, one number per line, digits only, and write nothing else.` : `${SLOW} Take your time.`);
        await firstText(sent);
        // If the answer has just ended there is no Stop to press; the turn record says which it was.
        await stopButton(page).click({ timeout: 5000 }).catch(() => undefined);
        const ended = await finish(sent);
        if (ended.status === 'completed' && LIVE) throw new Inconclusive('the answer finished before Stop took effect');
        expect(ended.status).toBe('cancelled');
        expect(sent.evidence.displayed?.ending).toBe('Stopped');
        const kept = (await answerText(sent.answer)).trim();
        m['charactersKept'] = kept.length;
        // Kept in the database, not only in the page.
        await page.reload();
        await expect.poll(async () => (await answerText(sent.answer)).trim().length).toBeGreaterThan(0);
        await expect(usageLine(page).last()).toContainText('Stopped');
        await evidenceShot(page, 'stopped');
        decide(m, 'the turn is recorded as cancelled, and the partial answer is still there after the page is loaded again', kept.length > 0);
        return '';
      },
    },

    {
      id: 'emergency-stop',
      name: 'Emergency stop ends a running turn, the user sees new turns paused, then resume',
      turns: plan(1, 0),
      needs: ['anthropic'],
      extra: true,
      body: async (m) => {
        const control = adminPage();
        undo.push({ what: 'new turns may be left PAUSED (Limits & Security)', scope: 'scenario', put: () => change(control, 'put', '/api/admin/pause', { paused: false }) });
        const sent = await send('emergency-stop', 'claude-code', CLAUDE_CODE_HAIKU, LIVE ? `Without using any tool, count from 1 to ${COUNT_TO}, one number per line, digits only, and write nothing else.` : `${SLOW} Take your time.`);
        await firstText(sent);
        await openAdminScreen(control, 'Overview');
        await control.getByRole('button', { name: 'Refresh' }).click();
        const running = control.getByRole('group', { name: 'Active turns' }).getByRole('row').nth(1);
        if (!(await expect(running).toContainText('Running', { timeout: 20_000 }).then(() => true, () => false))) {
          const now = await turnRecord(sent, () => true);
          if (LIVE && ENDED.has(now.status)) {
            await finish(sent);
            throw new Inconclusive('the answer finished before the administrator could stop it');
          }
          throw new Error(`The overview did not list the running turn (the turn is ${now.status}).`);
        }
        // The stop is for every account. It goes ahead only if this run's turn is the only one running.
        const others = (await getJson<Overview>(control, '/api/admin/overview?days=7')).activeTurns.filter((turn) => turn.chatId !== sent.chatId);
        if (others.length > 0) throw new NotRun(`${others.length} other turn(s) are running, and an emergency stop would end them too`);
        await openAdminScreen(control, 'Limits & Security');
        await control.getByRole('button', { name: 'Emergency stop' }).click();
        await control.getByRole('alertdialog', { name: 'Stop every running turn?' }).getByRole('button', { name: 'Stop all turns' }).click();
        const done = control.getByText(/Emergency stop done: \d+ running turns? (was|were) stopped\./);
        await expect(done).toBeVisible();
        m['adminMessage'] = clean(await done.innerText());
        await expect(control.getByText('New turns are paused', { exact: true })).toBeVisible();

        const ended = await finish(sent);
        if (ended.status === 'completed' && LIVE) throw new Inconclusive('the answer finished before the emergency stop');
        expect(ended.status).toBe('cancelled');
        expect(sent.evidence.displayed?.ending).toBe('Stopped');
        expect((await answerText(sent.answer)).trim().length, 'characters of the partial answer').toBeGreaterThan(0);

        // Refused before a turn exists: nothing is sent to a provider and the text comes back.
        await composer(page).fill('Are you there?');
        await sendButton(page).click();
        await expect(page.getByRole('alert').filter({ hasText: 'An administrator has paused new turns' })).toBeVisible();
        await expect(composer(page)).toHaveValue('Are you there?');
        m['turnsInChatAfterRefusal'] = (await getJson<TurnRow[]>(page, `/api/chats/${sent.chatId}/turns`)).length;
        await evidenceShot(page, 'user-sees-paused');
        await composer(page).fill('');
        await control.getByRole('button', { name: 'Resume new turns' }).click();
        await expect(control.getByText('New turns are allowed')).toBeVisible();
        decide(m, 'the running turn was cancelled by the emergency stop, a message sent while paused was refused without a turn being made, and new turns were allowed again', m['turnsInChatAfterRefusal'] === sent.index + 1);
        return '';
      },
    },

    {
      id: 'model-off-on',
      name: 'Administrator switches a model off for new chats and on again',
      turns: plan(0, 0),
      extra: true,
      body: async (m) => {
        const control = adminPage();
        const switched = OPENCODE_SONNET;
        await expectSwitchedOn(switched);
        undo.push({
          what: `${switched.agent} with ${switched.model} may be left SWITCHED OFF (Agents & Models)`,
          scope: 'scenario',
          put: () => change(control, 'put', '/api/admin/access', { agentId: switched.agentId, modelId: switched.modelId, enabled: true }),
        });
        const visitorContext = await browser.newContext();
        try {
          const visitor = await visitorContext.newPage();
          await becomeUser(visitor);
          expect(await isOffered(visitor, switched), 'offered before').toBe(true);
          await openAdminScreen(control, 'Agents & Models');
          const toggle = control.getByRole('switch', { name: `${switched.model} with ${switched.agent}` });
          await expect(toggle).toBeChecked();
          await toggle.click();
          await expect(control.getByText(`${switched.agent} \u00b7 ${switched.model} is no longer offered.`)).toBeVisible();
          expect(await isOffered(visitor, switched), 'offered while switched off').toBe(false);
          await toggle.click();
          await expect(control.getByText(`${switched.agent} \u00b7 ${switched.model} is offered again.`)).toBeVisible();
          decide(m, 'another user is offered the pair before, not while it is switched off, and again afterwards', await isOffered(visitor, switched));
        } finally {
          await visitorContext.close();
        }
        return `${switched.agent} with ${switched.model}; no turn`;
      },
    },

    {
      id: 'restart',
      name: 'Backend restart, then the chat continues on the same sandbox',
      turns: plan(2, 0),
      needs: ['anthropic'],
      extra: true,
      body: async (m) => {
        // Only when asked for: the run waits here until the named file exists, which is how the
        // person who stopped and started the API says it is running again.
        const signal = process.env['LIVE_RESTART_SIGNAL'] ?? '';
        if (signal === '') throw new NotRun('a manual step: set LIVE_RESTART_SIGNAL to a file path, restart the API when the run says so, then create that file');
        if (!chats.has('claude-code')) {
          const opening = await send('restart', 'claude-code', CLAUDE_CODE_HAIKU, LIVE ? 'Reply with one short sentence that says hello. Do not use any tool.' : 'Say hello.');
          expect((await finish(opening)).status, 'the turn before the restart').toBe('completed');
        }
        console.log(`Restart the application now (stop and start pnpm dev), then create the file ${signal}`);
        await expect.poll(() => existsSync(signal), { timeout: 600_000, intervals: [1000] }).toBe(true);
        await page.reload();
        const sent = await send('restart', 'claude-code', CLAUDE_CODE_HAIKU, 'In one short sentence, what did my first message in this chat ask for?');
        const ended = await finish(sent);
        m['sandboxCreatedForThisTurn'] = ended.sandboxCreated;
        expect(ended.status).toBe('completed');
        decide(m, 'a turn sent after the API was stopped and started completed in the same chat without a new sandbox', ended.sandboxCreated !== true);
        return 'the API was stopped and started between two turns of one chat';
      },
    },

    {
      id: 'usage-lines',
      name: 'Every turn of this run has its usage line',
      turns: plan(0, 0),
      body: (m) => {
        const ended = turns.filter((turn) => turn.status !== null);
        const missing = ended.filter((turn) => turn.displayed === null);
        m['turnsEnded'] = ended.length;
        m['turnsWithALine'] = ended.length - missing.length;
        m['notOnTheLine'] = 'Cache tokens, the cost the agent reported and the amount charged are not shown under an answer; they are in the turn record and summed in the control center.';
        decide(m, 'every turn that ended showed a usage line under its answer', missing.length === 0, missing.map((turn) => `${turn.scenario} in chat ${turn.chat}`).join(', '));
        return Promise.resolve(`${ended.length} turn(s)`);
      },
    },

    {
      id: 'totals',
      name: 'The control center\u2019s own count of this run: usage figures and spend per provider',
      turns: plan(0, 0),
      body: async (m) => {
        const control = adminPage();
        for (const label of chats.keys()) await keepChatMoney(label);
        await openAdminScreen(control, 'Overview');
        await control.getByRole('button', { name: 'Refresh' }).click();
        await control.waitForLoadState('networkidle');
        const shown: Record<string, string> = {};
        for (const label of ['Turns', 'Completed', 'Failed or interrupted', 'Stopped', 'Estimated from reported tokens', 'Reported by the agent', 'Charged against limits (reservation accounting)', 'Input', 'Output', 'Cache read', 'Cache write']) {
          shown[label] = await figure(control, label);
        }
        for (const name of ['Anthropic', 'OpenAI']) {
          shown[`Budget row: ${name}`] = (await control.getByRole('group', { name: 'Provider budgets' }).getByRole('row', { name: new RegExp(name) }).innerText()).replace(/\s+/g, ' ');
        }
        const overview = await getJson<Overview>(control, '/api/admin/overview?days=7');
        spend.after = chargedOf(overview);
        totals['shownOnOverview'] = shown;
        totals['period'] = 'Last 7 days on this server, every account; budgets are all time.';
        totals['after'] = { totals: overview.totals, latency: overview.latency, providers: overview.providers, byModel: overview.byModel };
        m['countedByTheApplicationMicroUsd'] = Object.fromEntries(PROVIDER_IDS.map((provider) => [provider, { before: spend.before?.[provider] ?? null, after: spend.after?.[provider] ?? null, inThisRun: (spend.after?.[provider] ?? 0) - (spend.before?.[provider] ?? 0), ceilingUsd: MAX_USD[provider] ?? null }]));
        await evidenceShot(control, 'admin-overview', [control.getByRole('banner')]);
        decide(m, 'the overview counts at least the turns of this run', overview.totals.turns >= turns.length, `${overview.totals.turns} counted, ${turns.length} started here`);
        return PROVIDER_IDS.map((provider) => `${provider} ${formatUsd((spend.after?.[provider] ?? 0) - (spend.before?.[provider] ?? 0))} counted in this run`).join(', ');
      },
    },
  ];

  /**
   * Signs the page in as a regular user made for this run. The administrator creates the
   * account, as for any user; the password is used once here and is not recorded.
   */
  const becomeUser = async (target: Page): Promise<void> => {
    const email = `validation-${crypto.randomUUID().slice(0, 8)}@example.test`;
    const created = await adminPage().request.post('/api/admin/users', { data: { email } });
    expect(created.status(), 'the administrator creates a user').toBe(201);
    const { id, password } = (await created.json()) as { id: string; password: string };
    // An account cannot be deleted, so it is left without a way in.
    undo.push({ what: 'an account made for this run (validation-...@example.test) may be left enabled (Users)', scope: 'run', put: () => change(adminPage(), 'put', `/api/admin/users/${id}/status`, { enabled: false }) });
    expect((await target.request.post('/api/session/sign-in', { data: { email, password } })).status(), 'the user signs in').toBe(200);
  };

  /** What only the dry run does to the test server before it looks at it: nothing here is ever done to the owner's application. */
  const prepareDryServer = async (admin: Page): Promise<void> => {
    if (LIVE) return;
    if (ENABLED.has('openai')) {
      const openai = (await getJson<ProvidersView>(admin, '/api/admin/providers')).providers.find((provider) => provider.id === 'openai');
      if (openai?.credential.source === 'none') {
        // A synthetic value for the stand-in, stored the way an administrator stores a key.
        await change(admin, 'put', '/api/admin/providers/openai/credential', { apiKey: `canary-walkthrough-${crypto.randomUUID()}` });
        undo.push({ what: 'the synthetic OpenAI credential of the dry run may be left stored', scope: 'run', put: () => change(admin, 'delete', '/api/admin/providers/openai/credential') });
      }
    }
    // To rehearse the spending rules: the test server's limits, lowered as an administrator lowers them.
    const lowered = PROVIDER_IDS.map((provider) => [provider, process.env[`DRY_APP_LIMIT_USD_${provider.toUpperCase()}`] ?? ''] as const).filter(([, value]) => value !== '');
    if (lowered.length > 0) {
      const { limits } = await getJson<LimitsView>(admin, '/api/admin/limits');
      const spendLimitMicroUsd = { ...limits.spendLimitMicroUsd };
      for (const [provider, value] of lowered) spendLimitMicroUsd[provider] = Math.round(Number(value) * 1_000_000);
      await change(admin, 'put', '/api/admin/limits', { ...limits, spendLimitMicroUsd });
    }
  };

  /**
   * Reads, and changes nothing on the owner's application: are the credentials present, what
   * are the limits, do they hold the ceilings given for this run, is there room for the planned
   * turns. Returns what stops the run before any turn, and what is only worth knowing.
   */
  const precheck = async (): Promise<{ fatal: string[]; remarks: string[] }> => {
    session.context = await browser.newContext();
    const admin = await session.context.newPage();
    await signIn(admin);
    session.admin = admin;
    await prepareDryServer(admin);
    const [catalog, limits, overview, routing] = await Promise.all([
      getJson<CatalogView>(admin, '/api/admin/catalog'),
      getJson<LimitsView>(admin, '/api/admin/limits'),
      getJson<Overview>(admin, '/api/admin/overview?days=7'),
      getJson<RoutingView>(admin, '/api/admin/routing'),
    ]);
    for (const model of catalog.models) providerOf.set(model.id, model.providerId);
    totals['before'] = { totals: overview.totals, providers: overview.providers };
    spend.before = chargedOf(overview);
    const fatal: string[] = [];
    const remarks: string[] = [];
    // The rule about ceilings is the same code in both modes; a dry run has ceilings only when it is given them.
    const overCeiling = limitProblems(limits.limits.spendLimitMicroUsd, MAX_USD);
    fatal.push(...overCeiling);
    const live = (problem: string): void => void (LIVE ? fatal : remarks).push(problem);
    if (limits.paused || overview.paused) live('New turns are paused. Resume them in Limits & Security first.');
    if (limits.damaged.length > 0) live('A stored setting cannot be read, so no turn can start.');
    if (LIVE && overview.activeTurns.length > 0) fatal.push(`${overview.activeTurns.length} turn(s) are running on this application; this run changes settings they would meet.`);

    const unknown = [...(ONLY ?? [])].filter((id) => !SCENARIOS.some((spec) => spec.id === id));
    if (unknown.length > 0) fatal.push(`LIVE_ONLY names ${unknown.join(', ')}, which is no scenario. The ids: ${SCENARIOS.map((spec) => spec.id).join(', ')}.`);
    const selected = SCENARIOS.filter((spec) => left(spec) === undefined);
    const reservation = limits.limits.reservationMicroUsd;
    const providers: Record<string, unknown> = {};
    for (const provider of catalog.providers) {
      const limit = limits.limits.spendLimitMicroUsd[provider.id];
      const charged = spend.before[provider.id];
      const planned = selected.reduce((sum, spec) => sum + spec.turns[provider.id], 0);
      const max = MAX_USD[provider.id];
      const stopLine = max === undefined ? null : Math.round(STOP_SHARE * max * 1_000_000);
      const afterPlan = charged + planned * reservation;
      const cheapest = [...catalog.models].filter((model) => model.providerId === provider.id).sort((a, b) => a.pricing.input + a.pricing.output - (b.pricing.input + b.pricing.output))[0];
      const used = PAID_PAIRS.find((pair) => pair.provider === provider.id)?.modelId;
      providers[provider.id] = {
        inThisRun: ENABLED.has(provider.id),
        credential: provider.credentialPresent ? 'present' : 'missing',
        spendingLimit: formatUsd(limit),
        ceilingForThisRun: max === undefined ? 'none given' : formatUsd(max * 1_000_000),
        countedSoFar: formatUsd(charged),
        plannedTurns: planned,
        countedAfterThePlan: formatUsd(afterPlan),
        newScenariosStopAbove: stopLine === null ? 'no ceiling given' : formatUsd(stopLine),
        cheapestModelInTheCatalog: cheapest?.id ?? null,
        modelThisRunUses: used ?? null,
        pricePerMillionTokens: cheapest?.pricing ?? null,
      };
      console.log(
        `${provider.label}: ${ENABLED.has(provider.id) ? 'in this run' : 'NOT in this run'}, credential ${provider.credentialPresent ? 'present' : 'MISSING'}, spending limit ${formatUsd(limit)}, counted so far ${formatUsd(charged)}. ` +
          `Planned ${planned} turn(s) at a reservation of ${formatUsd(reservation)}: ${formatUsd(afterPlan)} after the plan` +
          (stopLine === null ? '.' : `; new scenarios stop above ${formatUsd(stopLine)} (${STOP_SHARE * 100} % of ${formatUsd((max ?? 0) * 1_000_000)}).`),
      );
      if (cheapest !== undefined && used !== undefined && cheapest.id !== used) fatal.push(`${provider.label}: the cheapest model in the catalog is ${cheapest.id}, and this file sends turns to ${used}.`);
      if (!ENABLED.has(provider.id)) continue;
      if (!provider.credentialPresent) live(`${provider.label}: the credential is missing.`);
      else if (limit === 0) live(`${provider.label}: the spending limit is 0, so no turn may start.`);
      else usable.add(provider.id);
      if (planned > 0 && charged + planned * reservation > limit) {
        live(`${provider.label}: the limit of ${formatUsd(limit)} has no room for ${planned} more turn(s) at a reservation of ${formatUsd(reservation)} each on top of ${formatUsd(charged)}. Lower TURN_RESERVATION_USD or run fewer scenarios (LIVE_ONLY).`);
      }
      if (stopLine !== null && planned > 0 && afterPlan > stopLine) {
        remarks.push(`${provider.label}: the plan would bring the application's count to ${formatUsd(afterPlan)}, past the line of ${formatUsd(stopLine)} at which new scenarios stop, so the last scenarios will be recorded as BUDGET-STOP. A lower TURN_RESERVATION_USD makes each turn count for less.`);
      }
    }
    // A fallback already configured could send a turn of this run to a provider that was left out of it.
    for (const [operation, route] of Object.entries(routing.routes)) {
      for (const { agentId, modelId } of route.fallbacks) {
        const provider = providerOf.get(modelId);
        if (provider !== undefined && !ENABLED.has(provider)) live(`The route of ${operation} turns has a fallback to ${agentId} with ${modelId}, at ${provider}, which is not in LIVE_PROVIDERS. Remove the fallback or add the provider.`);
      }
    }
    for (const pair of PAID_PAIRS.filter((candidate) => ENABLED.has(candidate.provider))) {
      const enabled = catalog.models.find((model) => model.id === pair.modelId)?.agents.find((agent) => agent.agentId === pair.agentId)?.enabled;
      if (enabled !== true) live(`${pair.agent} with ${pair.model} is switched off or not in the catalog.`);
    }
    console.log(`Reservation per turn ${formatUsd(reservation)}, longest turn ${limits.limits.maxTurnSeconds} s, turns running at once ${limits.limits.maxActiveTurns}.`);
    Object.assign(preflight, {
      providers,
      reservationPerTurn: formatUsd(reservation),
      longestTurnSeconds: limits.limits.maxTurnSeconds,
      turnsRunningAtOnce: limits.limits.maxActiveTurns,
      pricingVersion: catalog.pricingVersion,
      scenariosSelected: selected.map((spec) => spec.id),
      stopsTheRun: fatal,
      remarks,
    });
    return { fatal, remarks };
  };

  let concluded = false;
  conclude = async () => {
    if (concluded) return;
    concluded = true;
    // Playground runs belong to the administrator, and a scenario that failed may have left its chat.
    let kept = 0;
    for (const chat of chats.values()) if (!(await deleted(chat))) kept += 1;
    chats.clear();
    if (kept > 0) note('cleanup', 'The chats of this run are deleted', 'FAIL', `${kept} chat(s) made by this run could not be deleted`);
    await undoChanges('run');
    writeRecord();
    console.log(`Evidence written to ${record.path}`);
    await session.context?.close();
  };

  try {
    let checked: { fatal: string[]; remarks: string[] };
    try {
      checked = await precheck();
    } catch (error) {
      checked = { fatal: [describeFailure(error)], remarks: [] };
      session.admin = undefined;
    }
    // Every turn of the run belongs to one regular user; without an administrator there is none.
    if (session.admin !== undefined) await becomeUser(page).catch((error: unknown) => checked.fatal.push(describeFailure(error)));
    const name = 'Precheck: credentials, limits within the ceilings of this run, room for the planned turns';
    if (checked.fatal.length > 0) {
      note('precheck', name, 'FAIL', `No scenario was started. ${checked.fatal.join(' ')}`);
      writeRecord();
    } else {
      note('precheck', name, 'PASS', checked.remarks.join(' '));
      writeRecord();
      await page.goto('/');
      await expect(composer(page)).toBeVisible();
      const ownChatsOnly = (await sidebarChats(page).count()) === 0;
      try {
        for (const spec of SCENARIOS) await scenario(spec);
      } finally {
        // This user was new, so every chat it lists was made here. Deleting them removes their sandboxes.
        if (ownChatsOnly) await deleteAllChats(page).catch(() => undefined);
      }
    }
  } finally {
    await conclude();
  }

  expect(results.filter((result) => result.status === 'FAIL').map((result) => `${result.id} ${result.name}: ${result.note}`)).toEqual([]);
});
