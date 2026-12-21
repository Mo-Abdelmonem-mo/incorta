import { existsSync } from 'node:fs';
import { type BrowserContext, expect, type Locator, type Page, test } from '@playwright/test';
import { LIVE, MODE } from '../../playwright.live.config';
import type { CatalogView, LimitsView, Overview, ProviderId } from '../../src/api/admin';
import type { TurnUsage } from '../../src/api/types';
import { formatDuration, formatUsd } from '../../src/lib/format';
import { ADMIN_EMAIL, ADMIN_PASSWORD, ASK, BUILD, composer, conversation, deleteAllChats, FAIL, ONE_PIXEL_PNG, openAdminScreen, REPLY, sidebarChats, SLOW, usageLine } from '../support';
import { clean, describeFailure, evidenceShot, parseUsageLine, type ScenarioResult, type Status, type TurnEvidence, writeEvidence } from './evidence';

/**
 * One walk through the workspace as a user and as an administrator, recorded scenario by
 * scenario. A scenario that fails is written down and the walk goes on.
 *
 * Dry mode runs against the scripted provider and proves this file, not a provider. Live mode
 * (see playwright.live.config.ts) drives the owner's running application, which calls the real
 * providers: every turn below is then a paid request.
 */

interface Pair {
  agent: string;
  model: string;
  agentId: string;
  modelId: string;
  provider: ProviderId;
}

const CLAUDE_CODE_HAIKU: Pair = { agent: 'Claude Code', model: 'Claude Haiku 5.5', agentId: 'claude-code', modelId: 'claude-haiku-5-5', provider: 'anthropic' };
const OPENCODE_MINI: Pair = { agent: 'OpenCode', model: 'GPT-5.4 mini', agentId: 'opencode', modelId: 'gpt-5.4-mini', provider: 'openai' };
const OPENCODE_HAIKU: Pair = { agent: 'OpenCode', model: 'Claude Haiku 5.5', agentId: 'opencode', modelId: 'claude-haiku-5-5', provider: 'anthropic' };
/** Switched off and on again by the administrator. No turn in this file uses it. */
const SWITCHED: Pair = { agent: 'OpenCode', model: 'Claude Sonnet 5.5', agentId: 'opencode', modelId: 'claude-sonnet-5-5', provider: 'anthropic' };

/**
 * Turns a live run starts, per provider. Each one reserves the configured amount against the
 * provider's spending limit, so the limit must have room for all of them before the first.
 * Anthropic: scenarios 1 to 8 with Claude Code, one with OpenCode, one for the emergency stop.
 */
const PLANNED_TURNS: Readonly<Record<ProviderId, number>> = { anthropic: 10, openai: 1 };

const COUNT_TO = 600;
const NOTE_TEXT = 'The heron lands at noon.';
const MARKER = LIVE ? 'MARIGOLD' : 'Built by the scripted provider';
const SERVE = `nohup node -e "require('http').createServer((q,s)=>require('fs').createReadStream('/workspace/index.html').pipe(s)).listen(8080,'0.0.0.0')" >/dev/null 2>&1 </dev/null &`;

/** What is typed into the composer. Dry mode uses the scripted provider's markers. */
const PROMPTS = LIVE
  ? {
      hello: 'Reply with one short sentence that says hello. Do not use any tool.',
      build: `Create /workspace/index.html containing exactly <h1>${MARKER}</h1>. Then run exactly this command once, so it is served in the background: ${SERVE} Then reply with one short sentence.`,
      install: 'In /workspace run `npm init -y && npm install is-number@7.0.0`, then tell me in one short sentence whether it succeeded.',
      recall: 'Without using any tool: which word did I ask you to put in the h1 of index.html? Reply with that word only.',
      long: `Without using any tool, count from 1 to ${COUNT_TO}, one number per line, digits only, and write nothing else.`,
      ask: 'Before anything else, use the AskUserQuestion tool to ask me one multiple-choice question, "Which colour?", with the options Blue and Green. After I answer, reply with only the colour I chose.',
      attach: 'Two files are attached. Reply with the exact text inside notes.txt and nothing else.',
      fail: null,
    }
  : {
      hello: 'Say hello.',
      build: `${BUILD} Build me a page.`,
      install: null,
      recall: 'What did you build?',
      long: `${SLOW} Take your time.`,
      ask: `${ASK} Pick a colour.`,
      attach: 'Read my notes.',
      fail: `${FAIL} This request is refused by the scripted provider.`,
    };

const TURN_TIMEOUT = LIVE ? 300_000 : 180_000;
const ENDED: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

/** The model, not the application, kept the scenario from showing anything. */
class Inconclusive extends Error {}
/** The scenario was not attempted, for the reason given. */
class NotRun extends Error {}
class Blocked extends Error {}

/** Scenario ids to run again on their own, for example `1c`; every other scenario is recorded as NOT RUN. */
const ONLY = ((): ReadonlySet<string> | undefined => {
  const named = (process.env['LIVE_ONLY'] ?? '').split(',').map((id) => id.trim()).filter((id) => id !== '');
  return named.length === 0 ? undefined : new Set(named);
})();

/**
 * A provider the owner leaves out of this run, for example because its spending limit cannot
 * be made to block. Only ever named explicitly: a missing key still stops the whole run.
 */
const SKIPPED = ((): ProviderId | undefined => {
  const named = process.env['LIVE_SKIP_PROVIDER'] ?? '';
  if (named === '') return undefined;
  if (named !== 'anthropic' && named !== 'openai') throw new Error('LIVE_SKIP_PROVIDER must be anthropic or openai.');
  return named;
})();

const sendButton = (page: Page): Locator => page.getByRole('button', { name: 'Send message' });
const stopButton = (page: Page): Locator => page.getByRole('button', { name: 'Stop the turn' });
const pill = (page: Page, label: string): Locator => page.getByRole('status').filter({ hasText: label });
const assistantMessages = (page: Page): Locator => conversation(page).locator('.is-assistant');
/** Tool calls, told apart from the reasoning block (also collapsible) by their state label. */
const toolCalls = (message: Locator): Locator => message.locator('[data-slot=collapsible-trigger]').filter({ hasText: /Running|Done|Failed|Did not finish/ });
const reasoning = (message: Locator): Locator => message.locator('[data-slot=collapsible-trigger]').filter({ hasText: /Thought|Thinking/ });
/** The answer's own text: the markdown blocks, without reasoning, tool calls or the usage line. */
const answerText = async (message: Locator): Promise<string> => (await message.locator('.size-full').allInnerTexts()).join('\n');
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function getJson<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path);
  if (!response.ok()) throw new Error(`GET ${path} answered ${response.status()}.`);
  return (await response.json()) as T;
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
  test.setTimeout(LIVE ? 40 * 60_000 : 30 * 60_000);
  const startedAt = new Date().toISOString();
  const results: ScenarioResult[] = [];
  const turns: TurnEvidence[] = [];
  const chats = new Map<string, { id: string; pair: Pair; turns: number }>();
  const usageLinesAtEnd: Record<string, string[]> = {};
  const preflight: Record<string, unknown> = {};
  const totals: Record<string, unknown> = {};
  /** Providers a turn may be sent to in this run. */
  const usable = new Set<ProviderId>();
  const session: { context: BrowserContext | undefined; admin: Page | undefined } = { context: undefined, admin: undefined };

  const record = (id: string, name: string, status: Status, note: string, ms: number | null, measurements: Record<string, unknown>): void => {
    results.push({ id, name, status, note: clean(note), ms, measurements });
    console.log(`${status.padEnd(9)} ${id.padEnd(4)} ${name}${note === '' ? '' : ` | ${clean(note)}`}`);
  };

  /** Runs one scenario. Its failure is recorded, never thrown, and no turn of its is left running. */
  const scenario = async (id: string, name: string, body: (measurements: Record<string, unknown>) => Promise<string>): Promise<void> => {
    if (ONLY !== undefined && !ONLY.has(id)) {
      record(id, name, 'NOT RUN', 'not selected by LIVE_ONLY in this run', null, {});
      return;
    }
    const measurements: Record<string, unknown> = {};
    const started = Date.now();
    await test.step(`${id} ${name}`, async () => {
      try {
        record(id, name, 'PASS', await body(measurements), Date.now() - started, measurements);
      } catch (error) {
        const status: Status = error instanceof Blocked ? 'BLOCKED' : error instanceof NotRun ? 'NOT RUN' : error instanceof Inconclusive ? 'FAIL-SOFT' : 'FAIL';
        record(id, name, status, describeFailure(error), Date.now() - started, measurements);
      }
      // A turn left running would count against the limit on turns running at once.
      try {
        if (await stopButton(page).isVisible()) {
          await stopButton(page).click();
          await expect(sendButton(page)).toBeVisible({ timeout: 30_000 });
        }
      } catch {
        // The next scenario finds out.
      }
    });
  };

  /** Set once the administrator is signed in: from then on the run may have changed a switch. */
  let touched = false;
  /** Puts back the two things this run switches: new turns allowed, and the pair it takes out of use. Says so loudly if it cannot. */
  const restore = async (): Promise<void> => {
    if (!touched || session.admin === undefined) return;
    const calls: Array<[string, string, unknown]> = [
      ['new turns may be left PAUSED', '/api/admin/pause', { paused: false }],
      [`${SWITCHED.agent} with ${SWITCHED.model} may be left SWITCHED OFF`, '/api/admin/access', { agentId: SWITCHED.agentId, modelId: SWITCHED.modelId, enabled: true }],
    ];
    for (const [consequence, path, data] of calls) {
      const ok = await session.admin.request.put(path, { data }).then((response) => response.ok(), () => false);
      if (!ok) {
        console.error(`RESTORE FAILED: ${consequence}. Check Limits & Security and Agents & Models in the control center.`);
        results.push({ id: 'restore', name: 'The application is given back as it was found', status: 'FAIL', note: consequence, ms: null, measurements: {} });
      }
    }
  };
  const adminPage = (): Page => {
    if (session.admin === undefined) throw new NotRun('the administrator is not signed in');
    return session.admin;
  };

  interface Sent {
    chatId: string;
    /** Position of the turn in its chat's turn list. */
    index: number;
    clickedAt: number;
    answer: Locator;
    evidence: TurnEvidence;
  }

  /** Types a message and sends it: in a new chat with the given agent and model, or in the chat already made under that label. */
  const send = async (
    scenarioId: string,
    label: string,
    pair: Pair,
    prompt: string,
    files: Array<{ name: string; mimeType: string; buffer: Buffer }> = [],
  ): Promise<Sent> => {
    if (pair.provider === SKIPPED) throw new Blocked(`${pair.provider} was left out of this run by LIVE_SKIP_PROVIDER`);
    if (!usable.has(pair.provider)) throw new NotRun(`${pair.provider} is not configured on this server`);
    const existing = chats.get(label);
    let answered = 0;
    if (existing === undefined) {
      await page.goto('/');
      await expect(composer(page)).toBeVisible();
      await pick(page, pair);
    } else {
      if (!page.url().endsWith(`/c/${existing.id}`)) await page.goto(`/c/${existing.id}`);
      await expect(composer(page)).toBeVisible();
      await expect(sendButton(page)).toBeVisible();
      answered = await assistantMessages(page).count();
    }
    await composer(page).fill(prompt);
    if (files.length > 0) {
      await page.locator('input[type=file][multiple]').setInputFiles(files);
      for (const file of files) await expect(page.getByRole('list', { name: 'Attached files' })).toContainText(file.name);
    }
    const clickedAt = Date.now();
    await sendButton(page).click();
    await page.waitForURL(/\/c\/[0-9a-f-]{36}$/);
    const chat = existing ?? { id: page.url().split('/c/')[1] ?? '', pair, turns: 0 };
    chats.set(label, chat);
    const evidence: TurnEvidence = {
      scenario: scenarioId,
      chat: label,
      agent: pair.agent,
      model: pair.model,
      provider: pair.provider,
      status: null,
      browserMs: { sandboxReadyPill: null, firstText: null, finished: null },
      displayed: null,
      record: null,
    };
    turns.push(evidence);
    chat.turns += 1;
    return { chatId: chat.id, index: chat.turns - 1, clickedAt, answer: assistantMessages(page).nth(answered), evidence };
  };

  /** Waits until the turn's own record says what `until` wants, and returns it. */
  const turnRecord = async (sent: Sent, until: (status: string) => boolean, timeout = TURN_TIMEOUT): Promise<TurnUsage> => {
    const deadline = Date.now() + timeout;
    for (;;) {
      const found = (await getJson<TurnUsage[]>(page, `/api/chats/${sent.chatId}/turns`))[sent.index];
      if (found !== undefined && until(found.status)) return found;
      const refusal = page.getByRole('alert').first();
      if (found === undefined && Date.now() > sent.clickedAt + 10_000 && (await refusal.isVisible())) {
        // The server refused the message, so no turn exists: it is not counted as one.
        const chat = chats.get(sent.evidence.chat);
        if (chat !== undefined) chat.turns -= 1;
        turns.splice(turns.indexOf(sent.evidence), 1);
        throw new Error(`The message was refused: ${await refusal.innerText()}`);
      }
      if (Date.now() > deadline) throw new Error(`The turn was still ${found?.status ?? 'not started'} after ${formatDuration(timeout)}.`);
      await page.waitForTimeout(500);
    }
  };

  const firstText = async (sent: Sent): Promise<number> => {
    await expect.poll(async () => (await answerText(sent.answer)).trim().length, { timeout: TURN_TIMEOUT, intervals: [100] }).toBeGreaterThan(0);
    sent.evidence.browserMs.firstText = Date.now() - sent.clickedAt;
    return sent.evidence.browserMs.firstText;
  };

  /** Waits for the turn to end, then reads the line the page shows under it. */
  const finish = async (sent: Sent, timeout = TURN_TIMEOUT): Promise<TurnUsage> => {
    const ended = await turnRecord(sent, (status) => ENDED.has(status), timeout);
    sent.evidence.browserMs.finished = Date.now() - sent.clickedAt;
    sent.evidence.status = ended.status;
    sent.evidence.record = {
      inputTokens: ended.inputTokens,
      outputTokens: ended.outputTokens,
      cacheReadTokens: ended.cacheReadTokens,
      cacheWriteTokens: ended.cacheWriteTokens,
      usageCostMicroUsd: ended.usageCostMicroUsd,
      chargedMicroUsd: ended.chargedMicroUsd,
      activeMs: ended.activeMs,
      waitingMs: ended.waitingMs,
      firstOutputMs: ended.firstOutputMs,
      sandboxReadyMs: ended.sandboxReadyMs,
      sandboxCreated: ended.sandboxCreated,
    };
    await expect(sendButton(page)).toBeVisible({ timeout: 30_000 });
    // The newest turn's line is the last one, once the page has read the turn list again.
    const line = usageLine(page).last();
    try {
      if (ended.activeMs !== null) await expect(line).toContainText(`Active ${formatDuration(ended.activeMs)}`, { timeout: 20_000 });
      sent.evidence.displayed = parseUsageLine(await line.innerText());
    } catch {
      sent.evidence.displayed = null;
    }
    return ended;
  };

  /** A one-line prompt in a new chat: the times to the ready pill and to the first text, and the answer. */
  const firstTurn = async (id: string, label: string, pair: Pair, measurements: Record<string, unknown>): Promise<string> => {
    const sent = await send(id, label, pair, PROMPTS.hello);
    const [sawStarting] = await Promise.all([
      pill(page, 'Sandbox starting').waitFor({ timeout: 20_000 }).then(() => true, () => false),
      expect(pill(page, 'Sandbox ready')).toBeVisible({ timeout: TURN_TIMEOUT }).then(() => {
        sent.evidence.browserMs.sandboxReadyPill = Date.now() - sent.clickedAt;
      }),
      firstText(sent),
    ]);
    const ended = await finish(sent);
    measurements['msToSandboxReadyPill'] = sent.evidence.browserMs.sandboxReadyPill;
    measurements['msToFirstText'] = sent.evidence.browserMs.firstText;
    measurements['sawSandboxStarting'] = sawStarting;
    measurements['reasoningPartShown'] = (await reasoning(sent.answer).count()) > 0;
    measurements['method'] = 'Browser clock, from the click on Send (includes creating the chat). The pill follows a status request every 1.5 s.';
    expect(ended.status).toBe('completed');
    if (!LIVE) await expect(sent.answer).toContainText(REPLY);
    expect(sent.evidence.displayed, 'the usage line under the answer').not.toBeNull();
    return `${pair.agent} with ${pair.model}`;
  };

  /** Opens the Files tab with a fresh listing. */
  const openFiles = async (): Promise<void> => {
    await page.getByRole('tab', { name: 'Files' }).click();
    await page.getByRole('button', { name: 'Refresh files' }).click();
  };

  const runScenarios = async (): Promise<void> => {
    await scenario('1', 'New chat, agent and model picked, streamed answer', (m) => firstTurn('1', 'A', CLAUDE_CODE_HAIKU, m));

    await scenario('2', 'Tool calls, the file in the tree and the viewer, the page in the preview', async (m) => {
      const sent = await send('2', 'B', CLAUDE_CODE_HAIKU, PROMPTS.build);
      const ended = await finish(sent);
      expect(ended.status).toBe('completed');
      m['toolCallsShown'] = await toolCalls(sent.answer).count();
      m['toolCallsDone'] = await toolCalls(sent.answer).filter({ hasText: 'Done' }).count();
      m['reasoningPartShown'] = (await reasoning(sent.answer).count()) > 0;
      expect(m['toolCallsDone'], 'tool calls shown as done').toBeGreaterThan(0);
      await page.getByRole('tab', { name: 'Preview' }).click();
      await expect(page.frameLocator('iframe[title="Application preview"]').getByText(MARKER)).toBeVisible();
      await evidenceShot(page, 'turn-with-tools-and-preview');
      await openFiles();
      await page.getByRole('button', { name: 'index.html', exact: true }).click();
      await expect(page.getByRole('region', { name: 'File index.html' })).toContainText(MARKER);
      await evidenceShot(page, 'files-and-viewer');
      return '';
    });

    await scenario('3', 'Package install through the mirror', async (m) => {
      if (PROMPTS.install === null) {
        throw new NotRun('the scripted provider has no script that runs npm; installs through the mirror are covered by pnpm test:integration');
      }
      const sent = await send('3', 'B', CLAUDE_CODE_HAIKU, PROMPTS.install);
      const ended = await finish(sent);
      expect(ended.status).toBe('completed');
      m['agentSaid'] = clean(await answerText(sent.answer));
      await openFiles();
      const modules = page.getByRole('button', { name: 'node_modules', exact: true });
      const listed = await modules.waitFor({ timeout: 20_000 }).then(() => true, () => false);
      m['nodeModulesListed'] = listed;
      if (listed) {
        if ((await modules.getAttribute('aria-expanded')) !== 'true') await modules.click();
        await expect(page.getByRole('button', { name: 'is-number', exact: true })).toBeVisible();
        return 'node_modules/is-number is in the file tree';
      }
      await page.getByRole('button', { name: 'package.json', exact: true }).click();
      await expect(page.getByRole('region', { name: 'File package.json' })).toContainText('"is-number"');
      return 'node_modules is not listed; package.json names the dependency and the agent reported the result';
    });

    await scenario('4', 'Follow-up that needs the earlier turns, on the same sandbox', async (m) => {
      const chat = chats.get('B');
      if (chat === undefined) throw new NotRun('scenario 2 did not create its chat');
      const watch = { done: false, sawStarting: false };
      const watching = (async () => {
        while (!watch.done) {
          if ((await pill(page, 'Sandbox starting').count()) > 0) watch.sawStarting = true;
          await page.waitForTimeout(250);
        }
      })();
      let sent: Sent;
      let ended: TurnUsage;
      try {
        sent = await send('4', 'B', CLAUDE_CODE_HAIKU, PROMPTS.recall);
        ended = await finish(sent);
      } finally {
        watch.done = true;
        await watching;
      }
      m['sawSandboxStarting'] = watch.sawStarting;
      m['sandboxCreatedForThisTurn'] = ended.sandboxCreated;
      expect(ended.status).toBe('completed');
      expect(watch.sawStarting, 'the sandbox pill went back to "starting"').toBe(false);
      expect(ended.sandboxCreated, 'the turn record says a new sandbox was created').not.toBe(true);
      await expect(pill(page, 'Sandbox ready')).toBeVisible();
      if (!LIVE) {
        await expect(sent.answer).toContainText(REPLY);
        return 'dry mode shows a second answer on the same sandbox; the recall itself needs a model';
      }
      expect((await answerText(sent.answer)).toUpperCase(), 'the answer names the marker word from the earlier turn').toContain(MARKER);
      return '';
    });

    await scenario('5', 'Refresh while the answer streams', async (m) => {
      const sent = await send('5', 'A', CLAUDE_CODE_HAIKU, PROMPTS.long);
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
      let ended: TurnUsage;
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
      // Text repeated by the replay would be on the resumed page and not in the stored answer.
      expect(text.startsWith(squash(resumed.text)), 'the stored answer begins with what the resumed stream showed').toBe(true);
      if (LIVE) {
        const numbers = (text.match(/\d+/g) ?? []).map(Number);
        m['numbersShown'] = numbers.length;
        m['lastNumber'] = numbers.at(-1) ?? null;
        // A model may add words of its own, so this is recorded and not judged.
        m['firstNumberOutOfOrderAt'] = numbers.findIndex((value, index) => index > 0 && value <= (numbers[index - 1] ?? 0));
      } else {
        expect(text.split(REPLY).length - 1).toBe(40);
      }
      return '';
    });

    await scenario('6', 'Stop keeps the partial answer', async (m) => {
      const sent = await send('6', 'A', CLAUDE_CODE_HAIKU, PROMPTS.long);
      await firstText(sent);
      // If the answer has just ended there is no Stop to press; the turn record says which it was.
      await stopButton(page).click({ timeout: 5000 }).catch(() => undefined);
      const ended = await finish(sent);
      if (ended.status === 'completed' && LIVE) throw new Inconclusive('the answer finished before Stop took effect');
      expect(ended.status).toBe('cancelled');
      expect(sent.evidence.displayed?.ending).toBe('Stopped');
      const kept = (await answerText(sent.answer)).trim();
      m['charactersKept'] = kept.length;
      expect(kept.length, 'characters of the partial answer').toBeGreaterThan(0);
      if (LIVE) expect((kept.match(/\d+/g) ?? []).length).toBeLessThan(COUNT_TO);
      else expect(kept.split(REPLY).length - 1).toBeLessThan(40);
      // Kept in the database, not only in the page.
      await page.reload();
      await expect.poll(async () => (await answerText(sent.answer)).trim().length).toBeGreaterThan(0);
      await expect(usageLine(page).last()).toContainText('Stopped');
      await evidenceShot(page, 'stopped');
      return '';
    });

    await scenario('7', 'The agent asks a question, the answer is given inline, the turn continues', async (m) => {
      const sent = await send('7', 'A', CLAUDE_CODE_HAIKU, PROMPTS.ask);
      const asked = await turnRecord(sent, (status) => status === 'awaiting_answer' || ENDED.has(status));
      if (asked.status !== 'awaiting_answer') {
        await finish(sent);
        throw new Inconclusive('model did not ask: the turn ended without a question, so the question form was not exercised');
      }
      const question = page.getByRole('form', { name: 'Agent question' });
      await expect(question).toBeVisible();
      if (!LIVE) await expect(question).toContainText('Which colour should the button be?');
      await evidenceShot(page, 'agent-question');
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
      expect((await answerText(sent.answer)).trim().length, 'text after the answer').toBeGreaterThan(0);
      return '';
    });

    await scenario('8', 'A text file and an image attached to a message', async (m) => {
      const sent = await send('8', 'A', CLAUDE_CODE_HAIKU, PROMPTS.attach, [
        { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from(NOTE_TEXT) },
        { name: 'pixel.png', mimeType: 'image/png', buffer: ONE_PIXEL_PNG },
      ]);
      const ended = await finish(sent);
      expect(ended.status).toBe('completed');
      const message = conversation(page).locator('.is-user').last();
      await expect(message).toContainText('notes.txt');
      const image = message.getByRole('img', { name: 'pixel.png' });
      await expect(image).toBeVisible();
      await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1);
      await openFiles();
      const folder = page.getByRole('button', { name: '.attachments', exact: true });
      await expect(folder).toBeVisible();
      if ((await folder.getAttribute('aria-expanded')) !== 'true') await folder.click();
      await expect(page.getByRole('button', { name: /pixel\.png$/ })).toBeVisible();
      await page.getByRole('button', { name: /notes\.txt$/ }).click();
      await expect(page.getByRole('region', { name: /File \.attachments\// })).toContainText(NOTE_TEXT);
      await evidenceShot(page, 'attachments');
      // Whether a model read the file is its behaviour; the files being there is the application's.
      if (LIVE) m['agentQuotedTheFile'] = (await answerText(sent.answer)).toLowerCase().includes('heron');
      return '';
    });

    await scenario('9', 'A turn the provider refuses is shown as failed', async () => {
      if (PROMPTS.fail === null) {
        throw new NotRun('not provoked on a paid provider; covered offline with the scripted provider (SCRIPT-FAIL) in pnpm test:browser and in dry mode');
      }
      const sent = await send('9', 'F', CLAUDE_CODE_HAIKU, PROMPTS.fail);
      const ended = await finish(sent);
      expect(ended.status).toBe('failed');
      await expect(page.getByRole('alert').filter({ hasText: 'The agent could not complete this turn.' })).toBeVisible();
      expect(sent.evidence.displayed?.ending).toBe('Failed');
      return '';
    });

    await scenario('1b', 'OpenCode with an OpenAI model', (m) => firstTurn('1b', 'C', OPENCODE_MINI, m));
    await scenario('1c', 'OpenCode with an Anthropic model', (m) => firstTurn('1c', 'D', OPENCODE_HAIKU, m));

    await scenario('10a', 'Administrator switches a model off for new chats and on again', async () => {
      const control = adminPage();
      const visitorContext = await browser.newContext();
      try {
        const visitor = await visitorContext.newPage();
        await becomeUser(visitor);
        expect(await isOffered(visitor, SWITCHED), 'offered before').toBe(true);
        await openAdminScreen(control, 'Agents & Models');
        const toggle = control.getByRole('switch', { name: `${SWITCHED.model} with ${SWITCHED.agent}` });
        await expect(toggle).toBeChecked();
        await toggle.click();
        await expect(control.getByText(`${SWITCHED.agent} \u00b7 ${SWITCHED.model} is no longer offered.`)).toBeVisible();
        expect(await isOffered(visitor, SWITCHED), 'offered while switched off').toBe(false);
        await toggle.click();
        await expect(control.getByText(`${SWITCHED.agent} \u00b7 ${SWITCHED.model} is offered again.`)).toBeVisible();
        expect(await isOffered(visitor, SWITCHED), 'offered after').toBe(true);
      } finally {
        await visitorContext.close();
        await restore();
      }
      return `${SWITCHED.agent} with ${SWITCHED.model}`;
    });

    await scenario('10b', 'Emergency stop ends a running turn, the user sees new turns paused, then resume', async (m) => {
      const control = adminPage();
      const sent = await send('10b', 'A', CLAUDE_CODE_HAIKU, PROMPTS.long);
      await firstText(sent);
      try {
        await openAdminScreen(control, 'Overview');
        await control.getByRole('button', { name: 'Refresh' }).click();
        const running = control.getByRole('group', { name: 'Active turns' }).getByRole('row').nth(1);
        if (!(await expect(running).toContainText('Running', { timeout: 20_000 }).then(() => true, () => false))) {
          const now = await turnRecord(sent, () => true);
          if (LIVE && ENDED.has(now.status)) throw new Inconclusive('the answer finished before the administrator could stop it');
          throw new Error(`The overview did not list the running turn (the turn is ${now.status}).`);
        }
        // The stop is for every account. It goes ahead only if this run's turn is the only one running.
        const others = (await getJson<Overview>(control, '/api/admin/overview?days=7')).activeTurns.filter((turn) => turn.chatId !== sent.chatId);
        if (others.length > 0) throw new NotRun(`${others.length} other turn(s) are running, and an emergency stop would end them too`);
        await openAdminScreen(control, 'Limits & Security');
        await control.getByRole('button', { name: 'Emergency stop' }).click();
        const dialog = control.getByRole('alertdialog', { name: 'Stop every running turn?' });
        await dialog.getByRole('button', { name: 'Stop all turns' }).click();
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
        m['turnsInChatAfterRefusal'] = (await getJson<TurnUsage[]>(page, `/api/chats/${sent.chatId}/turns`)).length;
        expect(m['turnsInChatAfterRefusal']).toBe(sent.index + 1);
        await evidenceShot(page, 'user-sees-paused');
        await composer(page).fill('');

        await control.getByRole('button', { name: 'Resume new turns' }).click();
        await expect(control.getByText('New turns are allowed')).toBeVisible();
      } finally {
        await restore();
      }
      return '';
    });

    await scenario('10c', 'Overview shows the usage figures', async (m) => {
      const control = adminPage();
      await openAdminScreen(control, 'Overview');
      await control.getByRole('button', { name: 'Refresh' }).click();
      await expect(control.getByRole('group', { name: 'Recent turns' }).getByRole('row').nth(1)).toBeVisible();
      await control.waitForLoadState('networkidle');
      const shown: Record<string, string> = {};
      for (const label of [
        'Turns',
        'Completed',
        'Failed or interrupted',
        'Stopped',
        'Estimated from reported tokens',
        'Reported by the agent',
        'Charged against limits (reservation accounting)',
        'Input',
        'Output',
        'Cache read',
        'Cache write',
      ]) {
        shown[label] = await figure(control, label);
      }
      for (const name of ['Anthropic', 'OpenAI']) {
        shown[`Budget row: ${name}`] = (await control.getByRole('group', { name: 'Provider budgets' }).getByRole('row', { name: new RegExp(name) }).innerText()).replace(/\s+/g, ' ');
      }
      for (const name of ['First output', 'Sandbox cold start', 'Sandbox warm reattach', 'Active time']) {
        const cells = control.getByRole('group', { name: 'Latency' }).getByRole('row', { name: new RegExp(`^${name}`) }).getByRole('cell');
        shown[`Latency p50: ${name}`] = (await cells.nth(0).innerText()).trim();
      }
      totals['shownOnOverview'] = shown;
      totals['period'] = 'Last 7 days on this server, every account; budgets are all time.';
      const overview = await getJson<Overview>(control, '/api/admin/overview?days=7');
      totals['after'] = { totals: overview.totals, latency: overview.latency, providers: overview.providers, byModel: overview.byModel };
      m['turnsShown'] = shown['Turns'];
      expect(overview.totals.turns, 'turns counted on the overview').toBeGreaterThanOrEqual(turns.length);
      await evidenceShot(control, 'admin-overview', [control.getByRole('banner')]);
      return '';
    });

    await scenario('11', 'Every turn of this run has its usage line', async (m) => {
      for (const [label, chat] of chats) {
        await page.goto(`/c/${chat.id}`);
        await expect(composer(page)).toBeVisible();
        await expect(sendButton(page)).toBeVisible();
        await page.waitForLoadState('networkidle');
        usageLinesAtEnd[label] = (await usageLine(page).allInnerTexts()).map(clean);
      }
      const ended = turns.filter((turn) => turn.status !== null);
      const missing = ended.filter((turn) => turn.displayed === null);
      m['turnsEnded'] = ended.length;
      m['turnsWithALine'] = ended.length - missing.length;
      m['notOnTheLine'] = 'Cache tokens, the cost the agent reported and the amount charged are not shown under an answer; they are in the turn record and summed on the overview.';
      expect(missing.map((turn) => `${turn.scenario} in chat ${turn.chat}`), 'ended turns without a usage line').toEqual([]);
      return '';
    });

    // Only when asked for: the run waits here until the named file exists, which is how the
    // person who stopped and started the API says it is running again.
    const restartSignal = process.env['LIVE_RESTART_SIGNAL'] ?? '';
    if (restartSignal !== '') {
      await scenario('12', 'Backend restart, then the chat continues on the same sandbox', async (m) => {
        if (!chats.has('A')) throw new NotRun('scenario 1 did not create its chat');
        console.log(`Restart the application now (stop and start pnpm dev), then create the file ${restartSignal}`);
        await expect.poll(() => existsSync(restartSignal), { timeout: 600_000, intervals: [1000] }).toBe(true);
        await page.reload();
        const sent = await send('12', 'A', CLAUDE_CODE_HAIKU, 'In one short sentence, what did my first message in this chat ask for?');
        const ended = await finish(sent);
        m['sandboxCreatedForThisTurn'] = ended.sandboxCreated;
        expect(ended.status).toBe('completed');
        expect(ended.sandboxCreated, 'the turn record says a new sandbox was created').not.toBe(true);
        return 'the API was stopped and started between two turns of one chat';
      });
    }
  };

  /**
   * Signs the page in as a regular user made for this run. The administrator creates the
   * account, as for any user; the password is used once here and is not recorded.
   */
  const becomeUser = async (target: Page): Promise<void> => {
    const email = `validation-${crypto.randomUUID().slice(0, 8)}@example.test`;
    const created = await adminPage().request.post('/api/admin/users', { data: { email } });
    expect(created.status(), 'the administrator creates a user').toBe(201);
    const { password } = (await created.json()) as { password: string };
    expect((await target.request.post('/api/session/sign-in', { data: { email, password } })).status(), 'the user signs in').toBe(200);
  };

  /**
   * Reads, and changes nothing: are the credentials present, what are the limits, is there room
   * for the planned turns. In live mode any problem ends the run before a turn is sent.
   */
  const precheck = async (): Promise<string[]> => {
    session.context = await browser.newContext();
    const admin = await session.context.newPage();
    await signIn(admin);
    session.admin = admin;
    const [catalog, limits, overview] = await Promise.all([
      getJson<CatalogView>(admin, '/api/admin/catalog'),
      getJson<LimitsView>(admin, '/api/admin/limits'),
      getJson<Overview>(admin, '/api/admin/overview?days=7'),
    ]);
    totals['before'] = { totals: overview.totals, providers: overview.providers };
    touched = true;
    const problems: string[] = [];
    if (limits.paused) problems.push('New turns are paused. Resume them in Limits & Security first.');
    if (limits.damaged.length > 0) problems.push('A stored setting cannot be read, so no turn can start.');
    const reservation = limits.limits.reservationMicroUsd;
    const providers: Record<string, unknown> = {};
    for (const provider of catalog.providers) {
      const limit = limits.limits.spendLimitMicroUsd[provider.id];
      const charged = overview.providers.find((candidate) => candidate.id === provider.id)?.chargedMicroUsd ?? 0;
      const room = reservation > 0 ? Math.max(0, Math.floor((limit - charged) / reservation)) : null;
      const planned = PLANNED_TURNS[provider.id];
      if (provider.id === SKIPPED) {
        providers[provider.id] = { leftOut: 'LIVE_SKIP_PROVIDER' };
        console.log(`${provider.label}: left out of this run by LIVE_SKIP_PROVIDER; its scenarios are recorded as BLOCKED.`);
        continue;
      }
      providers[provider.id] = { credential: provider.credentialPresent ? 'present' : 'missing', spendingLimit: formatUsd(limit), chargedSoFar: formatUsd(charged), roomForTurns: room, plannedTurns: planned };
      console.log(
        `${provider.label}: credential ${provider.credentialPresent ? 'present' : 'MISSING'}, spending limit ${formatUsd(limit)}, charged so far ${formatUsd(charged)}, ` +
          `room for ${room === null ? 'any number of' : String(room)} turns (a live run starts ${planned}).`,
      );
      if (!provider.credentialPresent) problems.push(`${provider.label}: the credential is missing.`);
      else if (limit === 0) problems.push(`${provider.label}: the spending limit is 0, so no turn may start.`);
      else if (room !== null && room < planned) {
        problems.push(
          `${provider.label}: the limit has room for ${room} turns at a reservation of ${formatUsd(reservation)} each, and this run starts ${planned}. ` +
            'Lower TURN_RESERVATION_USD in .env (the control center can only raise it) or raise the limit.',
        );
      } else usable.add(provider.id);
    }
    console.log(`Reservation per turn ${formatUsd(reservation)}, longest turn ${limits.limits.maxTurnSeconds} s, turns running at once ${limits.limits.maxActiveTurns}.`);
    if (LIVE && overview.activeTurns.length > 0) problems.push(`${overview.activeTurns.length} turn(s) are running on this application; the emergency-stop step would end them.`);
    if (LIVE && overview.paused) problems.push('New turns are paused on this application.');
    for (const pair of [CLAUDE_CODE_HAIKU, OPENCODE_MINI, OPENCODE_HAIKU, SWITCHED]) {
      const enabled = catalog.models.find((model) => model.id === pair.modelId)?.agents.find((agent) => agent.agentId === pair.agentId)?.enabled;
      if (enabled !== true && pair.provider !== SKIPPED) problems.push(`${pair.agent} with ${pair.model} is switched off or not in the catalog.`);
    }
    Object.assign(preflight, {
      providers,
      reservationPerTurn: formatUsd(reservation),
      longestTurnSeconds: limits.limits.maxTurnSeconds,
      turnsRunningAtOnce: limits.limits.maxActiveTurns,
      pricingVersion: catalog.pricingVersion,
      problems,
    });
    return problems;
  };

  let concluded = false;
  conclude = async () => {
    if (concluded) return;
    concluded = true;
    await restore();
    if (!results.some((result) => result.id === '12')) record('12', 'backend restart', 'NOT RUN', 'manual step, see docs', null, {});
    const perProvider: Record<string, number> = {};
    for (const turn of turns) perProvider[turn.provider] = (perProvider[turn.provider] ?? 0) + 1;
    const path = writeEvidence({
      mode: MODE,
      provider: LIVE ? 'real model providers, paid requests' : 'scripted local stand-in: not evidence of a live provider integration',
      startedAt,
      finishedAt: new Date().toISOString(),
      precheck: preflight,
      scenarios: results,
      turnsStarted: { total: turns.length, ...perProvider },
      turns,
      usageLinesAtEnd,
      appTotals: totals,
    });
    console.log(`Evidence written to ${path}`);
    await session.context?.close();
  };

  try {
    let problems: string[];
    try {
      problems = await precheck();
    } catch (error) {
      problems = [describeFailure(error)];
      session.admin = undefined;
    }
    // Every turn of the run belongs to one regular user; without an administrator there is none.
    if (session.admin !== undefined) await becomeUser(page).catch((error: unknown) => problems.push(describeFailure(error)));
    await page.goto('/');
    await expect(composer(page)).toBeVisible();
    const ownChatsOnly = (await sidebarChats(page).count()) === 0;
    // Dry mode goes on with whatever the test server has: a scenario that needs more says so.
    if (problems.length > 0 && (LIVE || session.admin === undefined)) {
      record('0', 'Precheck: credentials present, limits set, room for the planned turns', 'FAIL', problems.join(' '), null, {});
    } else {
      record('0', 'Precheck: credentials present, limits set, room for the planned turns', 'PASS', LIVE ? '' : problems.join(' '), null, {});
      try {
        await runScenarios();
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
