import { expect, type Locator, type Page, test } from '@playwright/test';
import { composer, conversation, deleteAllChats, expectFitsNarrowScreen, expectNoAccessibilityViolations, newAdminContext, sandboxPill, signInAsNewUser, usageLine, WHO, whoAnswered } from './support';

/**
 * Codex, and the OpenAI models with Codex and with OpenCode, chosen in the composer of a real
 * browser, against the real API, real sandboxes and the real agent CLIs. OpenAI is the local
 * scripted stand-in and its key a synthetic value, so nothing here is evidence of the live
 * service: it shows that the choice made on the screen is the agent and the model that run.
 *
 * The browser-test server starts without an OpenAI key. The first half of the test is that
 * state; then an administrator stores a key, and it is revoked again whatever happens, because
 * the other browser tests expect OpenAI to be not configured.
 *
 * This file's name sorts after admin.e2e.ts on purpose, like sandbox-acceptance.e2e.ts.
 */
test.describe.configure({ mode: 'serial' });

test.afterEach(async ({ page }) => {
  await deleteAllChats(page);
});

/** Synthetic. Only the stand-in on this machine is ever sent it. */
const KEY = `canary-browser-openai-${crypto.randomUUID()}`;
const NOT_CONFIGURED = 'OpenAI \u00b7 not configured';
const PROMPT = `${WHO} Who answers?`;
/** The stand-in's answer to `PROMPT`: the model id the request carried, on OpenAI's endpoint. */
const answerOf = (modelId: string): string => whoAnswered(modelId, '/v1/responses');

const agentPicker = (page: Page): Locator => page.getByRole('combobox', { name: 'Agent' });
const modelPicker = (page: Page): Locator => page.getByRole('combobox', { name: 'Model' });
const sendButton = (page: Page): Locator => page.getByRole('button', { name: 'Send message' });

/** Chooses from one of the composer's two pickers. */
async function pick(page: Page, picker: Locator, option: string): Promise<void> {
  await picker.click();
  await page.getByRole('option', { name: option }).click();
}

interface TurnRecord {
  status: string;
  agentId: string;
  modelId: string;
  requestedModelId: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  runtime: { attempts: Array<{ agentId?: string; modelId: string; result: string }> } | null;
}

const turnsOf = async (page: Page, chatId: string): Promise<TurnRecord[]> => (await (await page.request.get(`/api/chats/${chatId}/turns`)).json()) as TurnRecord[];

test('OpenAI models say why they cannot run while OpenAI has no key; with a key, Codex and OpenCode each answer with both models chosen in the composer', async ({ page, browser }) => {
  test.setTimeout(420_000);
  await signInAsNewUser(page);
  const admin = await newAdminContext(browser);
  try {
    // 1. No key. Codex only runs OpenAI models, and each says it is not configured, in the list and when chosen.
    await page.goto('/');
    await pick(page, agentPicker(page), 'Codex');
    await expect(modelPicker(page)).toContainText('GPT-5.6 Sol');
    await expect(modelPicker(page)).toContainText(NOT_CONFIGURED);
    await modelPicker(page).click();
    await expect(page.getByRole('option')).toHaveCount(2);
    for (const label of ['GPT-5.6 Sol', 'GPT-5.4 mini']) await expect(page.getByRole('option', { name: label })).toContainText(NOT_CONFIGURED);
    await page.keyboard.press('Escape');
    const note = page.locator('#composer-note');
    await expect(note).toHaveText('OpenAI is not configured on the server, so this model cannot run until its API key is set.');
    // OpenCode offers both providers: only the OpenAI models carry the mark.
    await pick(page, agentPicker(page), 'OpenCode');
    await modelPicker(page).click();
    await expect(page.getByRole('option')).toHaveCount(4);
    for (const label of ['GPT-5.6 Sol', 'GPT-5.4 mini']) await expect(page.getByRole('option', { name: label })).toContainText(NOT_CONFIGURED);
    for (const label of ['Claude Sonnet 5.5', 'Claude Haiku 5.5']) await expect(page.getByRole('option', { name: label })).not.toContainText('not configured');
    await page.keyboard.press('Escape');
    await pick(page, agentPicker(page), 'Codex');
    await expect(note).toContainText('OpenAI is not configured on the server');
    await expectNoAccessibilityViolations(page);
    await expectFitsNarrowScreen(page, async () => {
      await expect(note).toBeVisible();
    });

    // The message is refused by the server, with the reason. Nothing runs: no turn, no sandbox, no answer, and the text is handed back.
    await composer(page).fill(PROMPT);
    await sendButton(page).click();
    await page.waitForURL(/\/c\/[0-9a-f-]{36}$/);
    const chatId = page.url().split('/c/')[1] ?? '';
    await expect(page.getByRole('alert')).toHaveText(
      'No API key is configured for this model\u2019s provider. An administrator can add one under Providers & API Keys in the control center. Nothing was run.',
    );
    await expect(composer(page)).toHaveValue(PROMPT);
    await expect(page.getByText('No messages yet')).toBeVisible();
    await expect(conversation(page)).toHaveCount(0);
    await expect(sandboxPill(page, 'No sandbox yet')).toBeVisible();
    await expect(sendButton(page)).toBeVisible();
    expect(await turnsOf(page, chatId)).toEqual([]);
    await expectNoAccessibilityViolations(page);
    await expectFitsNarrowScreen(page);

    // 2. An administrator stores a key for OpenAI. It is in use at once; the page learns of it when it is loaded again.
    expect((await admin.request.put('/api/admin/providers/openai/credential', { data: { apiKey: KEY } })).status()).toBe(200);
    await page.reload();
    await expect(agentPicker(page)).toContainText('Codex');
    await expect(modelPicker(page)).toContainText('GPT-5.6 Sol');
    await expect(modelPicker(page)).not.toContainText('not configured');
    await expect(page.getByRole('alert')).toHaveCount(0);

    // Codex with GPT-5.6 Sol, the pair chosen on the new-chat screen: the answer names the model the provider was asked for.
    const log = conversation(page);
    await composer(page).fill(PROMPT);
    await sendButton(page).click();
    await expect(log.getByText(answerOf('gpt-5.6-sol'))).toHaveCount(1);
    await expect(sendButton(page)).toBeVisible();

    // Each further pair is chosen in the chat's own pickers, and the line under each answer says who gave it.
    const switchNote = page.locator('[data-slot=agent-switch-note]');
    const steps = [
      { picker: modelPicker(page), option: 'GPT-5.4 mini', pair: 'Codex with GPT-5.4 mini', line: 'Codex \u00b7 GPT-5.4 mini', modelId: 'gpt-5.4-mini', answers: 1 },
      { picker: agentPicker(page), option: 'OpenCode', pair: 'OpenCode with GPT-5.4 mini', line: 'OpenCode \u00b7 GPT-5.4 mini', modelId: 'gpt-5.4-mini', answers: 2 },
      { picker: modelPicker(page), option: 'GPT-5.6 Sol', pair: 'OpenCode with GPT-5.6 Sol', line: 'OpenCode \u00b7 GPT-5.6 Sol', modelId: 'gpt-5.6-sol', answers: 2 },
    ];
    for (const [index, step] of steps.entries()) {
      await pick(page, step.picker, step.option);
      await expect(switchNote).toContainText(`From the next message, ${step.pair} answers.`);
      await composer(page).fill(PROMPT);
      await sendButton(page).click();
      await expect(log.getByText(answerOf(step.modelId))).toHaveCount(step.answers);
      await expect(sendButton(page)).toBeVisible();
      await expect(usageLine(page)).toHaveCount(index + 2);
      await expect(usageLine(page).last()).toContainText(step.line);
    }
    await expect(usageLine(page).first()).toContainText('Codex \u00b7 GPT-5.6 Sol');
    await expect(usageLine(page).last()).toContainText('Tokens as reported:');
    await expect(page.getByRole('alert')).toHaveCount(0);

    // The stored turns agree: each ran on the pair that was asked for, at the first attempt, and reported tokens.
    const turns = await turnsOf(page, chatId);
    expect(turns.map((turn) => `${turn.agentId}/${turn.modelId} ${turn.status}`)).toEqual([
      'codex/gpt-5.6-sol completed',
      'codex/gpt-5.4-mini completed',
      'opencode/gpt-5.4-mini completed',
      'opencode/gpt-5.6-sol completed',
    ]);
    for (const turn of turns) {
      expect(turn.requestedModelId).toBeNull();
      expect(turn.runtime?.attempts).toEqual([expect.objectContaining({ agentId: turn.agentId, modelId: turn.modelId, result: 'used' })]);
      expect((turn.inputTokens ?? 0) + (turn.outputTokens ?? 0)).toBeGreaterThan(0);
    }

    await expectNoAccessibilityViolations(page);
    // On a narrow screen the workspace panel takes the place of the conversation, so it is closed first.
    await page.getByRole('button', { name: 'Close workspace panel' }).click();
    await expectFitsNarrowScreen(page, async () => {
      await expect(usageLine(page).last()).toBeVisible();
    });
  } finally {
    // OpenAI is left without a key, as every other browser test expects.
    await admin.request.delete('/api/admin/providers/openai/credential');
    const agents = (await (await page.request.get('/api/agents')).json()) as Array<{ id: string; models: Array<{ provider: string; available: boolean }> }>;
    expect(agents.flatMap((agent) => agent.models).filter((model) => model.provider === 'OpenAI' && model.available)).toEqual([]);
    await admin.close();
  }
});
