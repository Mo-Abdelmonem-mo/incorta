import { expect, test } from '@playwright/test';
import { composer, conversation, deleteAllChats, expectNoAccessibilityViolations, REPLY, signInAsNewUser, SLOW, startChat, usageLine } from './support';

/**
 * Changing the agent of an existing chat, in a browser, against the real API and real sandboxes.
 * The model is the local scripted provider. Both agents here use its Anthropic stand-in, so this
 * shows the change of agent and the new session; it is not evidence of a change of provider.
 */
test.describe.configure({ mode: 'serial' });

test.beforeEach(async ({ page }) => {
  await signInAsNewUser(page);
});

test.afterEach(async ({ page }) => {
  await deleteAllChats(page);
});

test('the owner changes the agent of a chat, and the next answer comes from the new agent', async ({ page }) => {
  test.setTimeout(300_000);
  await page.goto('/');
  await page.getByRole('combobox', { name: 'Agent' }).click();
  await page.getByRole('option', { name: 'Claude Code' }).click();
  await expect(page.getByRole('combobox', { name: 'Model' })).toContainText('Claude Sonnet 5.5');
  await composer(page).fill('Say hello.');
  await page.getByRole('button', { name: 'Send message' }).click();
  await page.waitForURL(/\/c\/[0-9a-f-]{36}$/);
  const log = conversation(page);
  await expect(log.getByText(REPLY)).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();

  // The chat's own pickers, where the agent and model used to be plain text.
  const agent = page.getByRole('combobox', { name: 'Agent' });
  const model = page.getByRole('combobox', { name: 'Model' });
  await expect(agent).toContainText('Claude Code');
  await expect(agent).toBeEnabled();
  // One agent so far: the line under the answer has no need to say which.
  await expect(usageLine(page)).toHaveCount(1);
  await expect(usageLine(page)).not.toContainText('Claude Code');
  const totals = page.locator('[data-slot=chat-totals]');
  await expect(totals).toContainText('This chat: 1 turn');

  await agent.click();
  await page.getByRole('option', { name: 'OpenCode' }).click();
  const note = page.locator('[data-slot=agent-switch-note]');
  await expect(note).toHaveText(
    /From the next message, OpenCode with Claude Sonnet 5\.5 answers\. Your files and the conversation so far are carried over; the previous agent\u2019s own session is not\./,
  );
  await expect(note).toHaveRole('status');
  await expect(agent).toContainText('OpenCode');
  await expect(model).toContainText('Claude Sonnet 5.5');
  await expectNoAccessibilityViolations(page);
  // On a narrow screen the workspace panel takes the place of the conversation, so it is closed first.
  const closeWorkspace = page.getByRole('button', { name: 'Close workspace panel' });
  if (await closeWorkspace.isVisible()) await closeWorkspace.click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(note).toBeVisible();
  // The layout follows the new width a render later, so the check waits; an overflow that stays still fails it.
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expectNoAccessibilityViolations(page);
  await page.setViewportSize({ width: 1440, height: 900 });

  // The change is stored, not only shown.
  await page.reload();
  await expect(page.getByRole('combobox', { name: 'Agent' })).toContainText('OpenCode');

  // While a turn runs the pickers are off, and say why.
  await composer(page).fill(`${SLOW} Take your time.`);
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('button', { name: 'Stop the turn' })).toBeVisible();
  await expect(agent).toBeDisabled();
  await expect(model).toBeDisabled();
  await expect(agent).toHaveAccessibleDescription(/cannot be changed while a turn is running or waiting for an answer/);
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible({ timeout: 120_000 });
  await expect(agent).toBeEnabled();

  // The answer after the change names the agent that gave it; so does the one before, now that there are two.
  await expect(usageLine(page)).toHaveCount(2);
  await expect(usageLine(page).last()).toContainText('OpenCode \u00b7 Claude Sonnet 5.5');
  await expect(usageLine(page).first()).toContainText('Claude Code \u00b7 Claude Sonnet 5.5');
  await expect(log.getByText('Say hello.')).toHaveCount(1);

  // The chat's totals, closed until asked for, with the money called an estimate.
  await expect(totals).toContainText('This chat: 2 turns');
  await totals.locator('summary').click();
  await expect(totals).toContainText('Working time');
  await expect(totals).toContainText('It is not a bill.');
  await expectNoAccessibilityViolations(page);
});

test('a change the server refuses is said, and the chat keeps its agent', async ({ page }) => {
  await startChat(page, 'Say hello.');
  await expect(conversation(page).getByText(REPLY)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
  const before = (await page.getByRole('combobox', { name: 'Agent' }).innerText()).trim();
  await page.route('**/api/chats/*', async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ code: 'turn_in_progress', message: 'The agent and model cannot be changed while this chat is running a turn.' }) });
  });
  await page.getByRole('combobox', { name: 'Agent' }).click();
  await page.getByRole('option').filter({ hasNotText: before }).first().click();
  const note = page.locator('[data-slot=agent-switch-note]');
  await expect(note).toHaveRole('alert');
  await expect(note).toContainText('The agent and model were not changed.');
  await expect(page.getByRole('combobox', { name: 'Agent' })).toContainText(before);
  await note.getByRole('button', { name: 'Dismiss message' }).click();
  await expect(note).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});
