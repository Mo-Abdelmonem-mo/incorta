import { expect, test } from '@playwright/test';
import { conversation, deleteAllChats, expectNoAccessibilityViolations, openAdminScreen, REPLY, shot, signInAsAdmin, signInAsNewUser, startChat } from './support';

/**
 * The operational controls on the Overview in a browser, against the real API and a real
 * sandbox. The model is the scripted provider, so none of this is evidence of a live provider.
 */
test.describe.configure({ mode: 'serial' });

test.afterEach(async ({ page }) => {
  await deleteAllChats(page);
});

test('shows health, trends, sandboxes and usage by chat on the Overview, and deletes a sandbox only after saying what is lost', async ({ page, browser }) => {
  test.setTimeout(360_000);
  // `page` is an ordinary user whose chat has a sandbox; the administrator is another browser.
  const user = await signInAsNewUser(page);
  const chatId = await startChat(page, 'Say hello.');
  await expect(conversation(page).getByText(REPLY)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
  const short = chatId.slice(0, 8);

  const adminContext = await browser.newContext();
  const admin = await adminContext.newPage();
  try {
    await signInAsAdmin(admin);
    const main = admin.getByRole('main');

    // Provider and model health: words, not colour alone.
    const providerHealth = admin.getByRole('group', { name: 'Provider health' });
    await expect(providerHealth.getByRole('row', { name: /Anthropic/ })).toContainText('Enabled');
    const modelHealth = admin.getByRole('group', { name: 'Model health' });
    await expect(modelHealth.getByRole('row', { name: /Claude Sonnet 5\.5/ })).toContainText('Closed: Available');
    await expect(modelHealth.getByRole('row', { name: /Claude Sonnet 5\.5/ })).toContainText('Offered with');

    // Trends: four named pictures, and the same numbers as a table on request.
    const trends = admin.getByRole('region', { name: 'Trends' });
    await expect(trends.getByRole('img')).toHaveCount(4);
    await expect(trends.getByRole('img', { name: /^Turns started per day: 14 points\. Highest \d/ })).toBeVisible();
    await expect(trends.getByText('estimate, in the window')).toBeVisible();
    await trends.getByText('Show the numbers behind the charts').click();
    const numbers = admin.getByRole('group', { name: 'Numbers behind the charts' });
    await expect(numbers.getByRole('row')).toHaveCount(15);
    await admin.getByRole('combobox', { name: 'Window of the charts' }).click();
    await admin.getByRole('option', { name: 'Last 24 hours, by hour' }).click();
    await expect(trends.getByRole('img', { name: /^Turns started per hour: 24 points/ })).toBeVisible();

    // Usage by chat: the chat by the start of its id and its owner, with cache tokens and three money columns.
    const usage = admin.getByRole('group', { name: 'Usage by chat' });
    const usageRow = usage.getByRole('row', { name: new RegExp(short) });
    await expect(usageRow).toContainText(user.email);
    await expect(usageRow).toContainText('Claude Code \u00b7 Claude Sonnet 5.5');
    for (const heading of ['Cache read', 'Cache write', 'Est. from tokens', 'Agent-reported', 'Charged']) {
      await expect(usage.getByRole('columnheader', { name: heading, exact: true })).toBeVisible();
    }
    await expect(usageRow).toContainText('$0.5000');

    // Sandboxes: the user's sandbox, with its owner, state and limits.
    const sandboxes = admin.getByRole('group', { name: 'Sandboxes' });
    const row = sandboxes.getByRole('row', { name: new RegExp(user.email) });
    await expect(row).toContainText(short);
    await expect(row).toContainText('Running');
    await expect(row).toContainText('limit 2Gi');
    // Nothing a user or a model wrote is on this screen, titles included.
    await expect(main).not.toContainText('Say hello.');
    await expect(main).not.toContainText(REPLY);
    await shot(admin, '28-admin-operations');
    await expectNoAccessibilityViolations(admin);

    const { snapshotsAvailable } = (await (await admin.request.get('/api/admin/sandboxes')).json()) as { snapshotsAvailable: boolean };
    const manage = row.getByRole('button', { name: `Manage the sandbox of chat ${short}` });
    if (snapshotsAvailable) {
      await manage.click();
      await admin.getByRole('menuitem', { name: 'Save workspace' }).click();
      await expect(admin.getByText(`The workspace of chat ${short} was saved (version 1`, { exact: false })).toBeVisible();
      await expect(row).toContainText('Version 1');
    } else {
      // Without object storage the reason is on the page, and only deleting is offered.
      await expect(admin.getByText('Saving is not available.')).toBeVisible();
      await expect(row).toContainText('No object storage is configured');
      await manage.click();
      await expect(admin.getByRole('menuitem', { name: 'Save workspace' })).toBeDisabled();
      await expect(admin.getByRole('menuitem', { name: 'Save and stop' })).toBeDisabled();
      await admin.keyboard.press('Escape');
    }

    // Deleting says what is lost before anything happens; cancelling changes nothing.
    await manage.click();
    await admin.getByRole('menuitem', { name: 'Delete without saving' }).click();
    const dialog = admin.getByRole('alertdialog', { name: new RegExp(`Delete the sandbox of chat ${short}`) });
    await expect(dialog).toContainText('Everything running in it is lost');
    await expect(dialog).toContainText(snapshotsAvailable ? 'that saved copy is kept' : 'all of its files are lost');
    await expect(dialog).toContainText('The conversation itself is kept.');
    await shot(admin, '29-admin-sandbox-delete-confirm');
    await expectNoAccessibilityViolations(admin);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(row).toContainText('Running');

    await manage.click();
    await admin.getByRole('menuitem', { name: 'Delete without saving' }).click();
    await dialog.getByRole('button', { name: 'Delete without saving' }).click();
    await expect(admin.getByText(`The sandbox of chat ${short} was deleted without saving.`)).toBeVisible();
    await expect(sandboxes.getByRole('row', { name: new RegExp(`${short}.*Running`) })).toHaveCount(0);

    // Narrow screen: the page itself never scrolls sideways, and stays accessible.
    await admin.setViewportSize({ width: 390, height: 844 });
    await admin.waitForLoadState('networkidle');
    expect(await admin.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await shot(admin, '30-admin-operations-narrow');
    await expectNoAccessibilityViolations(admin);
    await admin.setViewportSize({ width: 1440, height: 900 });

    // Each action is in the audit log with ids and an outcome.
    await openAdminScreen(admin, 'Limits & Security');
    const audit = admin.getByRole('group', { name: 'Audit log' });
    await expect(audit.getByRole('row', { name: /sandbox_delete/ }).first()).toContainText(chatId);
    await expect(audit.getByRole('row', { name: /sandbox_delete/ }).first()).toContainText('"outcome":"ok"');

    // The user's conversation is still there.
    await page.reload();
    await expect(conversation(page).getByText(REPLY)).toBeVisible();
  } finally {
    await adminContext.close();
  }
});
