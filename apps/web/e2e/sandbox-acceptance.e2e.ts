import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { type BrowserContext, expect, type Locator, type Page, test } from '@playwright/test';
import {
  BUILD,
  composer,
  conversation,
  deleteAllChats,
  expectFitsNarrowScreen,
  expectNoAccessibilityViolations,
  listedSandbox,
  newAdminContext,
  openAdminScreen,
  REPLY,
  sandboxPill,
  setIdleStopSeconds,
  signInAsAdmin,
  signInAsNewUser,
  snapshotsAvailable,
  startChat,
} from './support';

/**
 * What the owner of a chat, and an administrator, see when a real sandbox stops or is lost: by
 * the application's own idle timer, by its containers being removed under the application, and
 * from the control center. In a browser, against the real API, object storage, real sandboxes
 * and the real Claude Code CLI. No response is stubbed. The model is the local scripted
 * provider, so none of this is evidence of a live provider.
 *
 * This file's name sorts after admin.e2e.ts on purpose: that file expects the first Anthropic
 * turn of the run to be its own (it reads the provider's total charge), and every test here
 * runs turns.
 */
test.describe.configure({ mode: 'serial' });

// Deleting the user's chats removes their sandboxes and saved workspaces, so nothing is left behind.
test.afterEach(async ({ page }) => {
  await deleteAllChats(page);
});

const BUILT = 'The page is being served on port 8080.';
const PAGE_SOURCE = '<h1>Built by the scripted provider</h1>';
const STOPPED = 'Sandbox stopped, files saved';
const SANDBOX_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const workspace = (page: Page): Locator => page.getByRole('complementary', { name: 'Workspace' });
const sendButton = (page: Page): Locator => page.getByRole('button', { name: 'Send message' });
/** The line under the chat's header that says what the pill is too short to say. */
const lifecycleNote = (page: Page): Locator => page.locator('[data-slot=sandbox-lifecycle]');

/** Sends a build prompt: the scripted agent writes index.html and serves it on the preview port. Waits for the turn to end. */
async function expectBuilt(page: Page, builds: number): Promise<void> {
  await expect(conversation(page).getByText(BUILT)).toHaveCount(builds);
  await expect(sendButton(page)).toBeVisible();
  await expect(sandboxPill(page, 'Sandbox ready')).toBeVisible();
  await page.getByRole('tab', { name: 'Preview' }).click();
  await expect(page.frameLocator('iframe[title="Application preview"]').getByRole('heading', { name: 'Built by the scripted provider' })).toBeVisible();
}

/** Starts a chat with a build prompt and returns its id once the page is being served. */
async function buildPage(page: Page): Promise<string> {
  const chatId = await startChat(page, `${BUILD} Build me a page.`);
  await expectBuilt(page, 1);
  return chatId;
}

/** The Files tab, with its listing read again from the sandbox and no longer loading. */
async function openFiles(page: Page): Promise<void> {
  await page.getByRole('tab', { name: 'Files' }).click();
  await page.getByRole('button', { name: 'Refresh files' }).click();
  await expect(workspace(page).locator('[aria-busy=true]')).toHaveCount(0);
}

/** The Files tab lists index.html and the viewer shows the page the agent wrote. */
async function expectBuiltFile(page: Page): Promise<void> {
  await openFiles(page);
  await page.getByRole('button', { name: 'index.html' }).click();
  await expect(page.getByRole('region', { name: 'File index.html' })).toContainText(PAGE_SOURCE);
}

/** Sends a message that is not a build prompt, and sees the sandbox starting, the answer, and the sandbox ready. */
async function sendAndSeeSandboxStart(page: Page, message: string, replies: number): Promise<void> {
  // From the Preview tab: with the Files tab open, the listing is asked for while the sandbox is still starting.
  await page.getByRole('tab', { name: 'Preview' }).click();
  await composer(page).fill(message);
  await sendButton(page).click();
  await expect(sandboxPill(page, 'Sandbox starting')).toBeVisible();
  await expect(conversation(page).getByText(REPLY)).toHaveCount(replies);
  await expect(sendButton(page)).toBeVisible();
  await expect(sandboxPill(page, 'Sandbox ready')).toBeVisible();
  // Processes are never carried over: nothing is served until the agent runs the app again.
  await expect(workspace(page)).toContainText('Nothing is being served yet');
}

/** The state on a narrow screen: once with the workspace panel in place of the conversation, once with the conversation. */
async function expectStateFitsNarrowScreen(page: Page, pill: string, panelTitle: string): Promise<void> {
  await expectFitsNarrowScreen(page, async () => {
    await expect(workspace(page)).toContainText(panelTitle);
  });
  await page.getByRole('button', { name: 'Close workspace panel' }).click();
  await expectFitsNarrowScreen(page, async () => {
    // Below the header here, in a row of its own.
    await expect(sandboxPill(page, pill)).toBeVisible();
  });
  await page.getByRole('button', { name: 'Open workspace panel (preview and files)' }).click();
}

/** What the owner is shown while the chat's sandbox is stopped with its files saved. */
async function expectStoppedState(page: Page): Promise<void> {
  await expect(sandboxPill(page, STOPPED)).toBeVisible();
  await expect(lifecycleNote(page)).toContainText(/^Stopped to save resources\. Files were saved .+ and come back with your next message\.$/);
  // The conversation is untouched and a message can be written.
  await expect(conversation(page).getByText(BUILT)).toBeVisible();
  await expect(composer(page)).toBeEnabled();

  // Both tabs of the workspace say the same thing; nothing is loading, framed or reported as a failure.
  await page.getByRole('tab', { name: 'Files' }).click();
  await expect(workspace(page)).toContainText('The sandbox is stopped');
  await expect(workspace(page)).toContainText('its files were saved. Your next message starts a sandbox with those files in it.');
  await expect(workspace(page).getByRole('button', { name: 'index.html' })).toHaveCount(0);
  await page.getByRole('tab', { name: 'Preview' }).click();
  await expect(workspace(page)).toContainText('The sandbox is stopped');
  await expect(workspace(page)).toContainText('ask the agent to run the app again to see the preview.');
  await expect(page.locator('iframe[title="Application preview"]')).toHaveCount(0);
  await expect(workspace(page).locator('[aria-busy=true]')).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expectNoAccessibilityViolations(page);
  await expectStateFitsNarrowScreen(page, STOPPED, 'The sandbox is stopped');
}

/**
 * Removes the two containers of a chat's sandbox behind the back of the sandbox server and the
 * API, the way a crash of the container runtime would. The id is the one the control center
 * lists for this chat, which this test created; no other container is ever named.
 */
async function removeContainersOf(admin: BrowserContext, chatId: string): Promise<string> {
  const sandboxId = (await listedSandbox(admin, chatId))?.sandboxId ?? '';
  expect(sandboxId).toMatch(SANDBOX_ID);
  const containers = [`sandbox-${sandboxId}`, `sandbox-egress-${sandboxId}`];
  // Docker prints each name it removed, and fails for a name it does not have.
  const { stdout } = await promisify(execFile)('docker', ['rm', '--force', ...containers]);
  expect(stdout.split('\n').map((name) => name.trim()).filter((name) => name !== '').sort()).toEqual(containers.sort());
  return sandboxId;
}

test('an idle sandbox is saved and stopped by the application\u2019s own timer, the owner sees it without a reload, and the next message brings the files back', async ({ page, browser }) => {
  // The application looks for idle sandboxes once a minute, and that interval is not shortened here.
  test.setTimeout(420_000);
  await signInAsNewUser(page);
  const admin = await newAdminContext(browser);
  try {
    expect(await snapshotsAvailable(admin), 'object storage must be configured: without it no sandbox is ever stopped with its files kept').toBe(true);
    const chatId = await buildPage(page);
    await expectBuiltFile(page);
    const running = await listedSandbox(admin, chatId);
    expect(running).toMatchObject({ lifecycle: 'running', snapshot: null });

    // Only the time a sandbox may sit unused is shortened (15 minutes by default), and it is put
    // back whatever happens. Nothing here calls the lifecycle: the page is left open and alone.
    const usual = await setIdleStopSeconds(5);
    try {
      await expect(sandboxPill(page, STOPPED)).toBeVisible({ timeout: 150_000 });
    } finally {
      await setIdleStopSeconds(usual);
    }
    // It was the idle stop that did it, and the sandbox is gone: only the saved workspace is left.
    expect(await listedSandbox(admin, chatId)).toMatchObject({ sandboxId: null, lifecycle: 'stopped', snapshot: { version: 1, reason: 'idle' }, error: null });

    await expectStoppedState(page);
    // Not a build prompt: the scripted agent writes nothing this turn, so the file can only have come from the saved copy.
    await sendAndSeeSandboxStart(page, 'Say hello.', 1);
    await expect(lifecycleNote(page)).toHaveCount(0);
    await expectBuiltFile(page);
    await expect(conversation(page).getByText(BUILT)).toBeVisible();

    const turns = (await (await page.request.get(`/api/chats/${chatId}/turns`)).json()) as Array<{ status: string; sandboxCreated: boolean | null }>;
    expect(turns.map((turn) => [turn.status, turn.sandboxCreated])).toEqual([
      ['completed', true],
      ['completed', true],
    ]);
    const restored = await listedSandbox(admin, chatId);
    expect(restored?.lifecycle).toBe('running');
    expect(restored?.sandboxId).toMatch(SANDBOX_ID);
    expect(restored?.sandboxId).not.toBe(running?.sandboxId);
  } finally {
    await admin.close();
  }
});

test('a sandbox whose containers are removed under the application is shown as gone without a reload, and the next message recovers: empty when nothing was saved, with the saved files when a copy exists', async ({ page, browser }) => {
  test.setTimeout(420_000);
  await signInAsNewUser(page);
  const admin = await newAdminContext(browser);
  try {
    expect(await snapshotsAvailable(admin), 'object storage must be configured for the second half of this test').toBe(true);
    const chatId = await buildPage(page);
    await expectBuiltFile(page);
    const lost = await removeContainersOf(admin, chatId);

    // The open page, left alone: the pill and both tabs say the sandbox is gone. No spinner, no alert, nothing framed.
    await expect(sandboxPill(page, 'Sandbox expired')).toBeVisible();
    await expect(workspace(page)).toContainText('The sandbox has expired');
    await expect(workspace(page)).toContainText('Your next message starts a new, empty workspace, so the earlier files are not carried over.');
    await expect(workspace(page).getByRole('button', { name: 'index.html' })).toHaveCount(0);
    await page.getByRole('tab', { name: 'Preview' }).click();
    await expect(workspace(page)).toContainText('The sandbox has expired');
    await expect(page.locator('iframe[title="Application preview"]')).toHaveCount(0);
    await expect(workspace(page).locator('[aria-busy=true]')).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
    // The application reports a sandbox that is gone as absent, never as an error or as still ready.
    await expect(sandboxPill(page, 'Sandbox error')).toHaveCount(0);
    await expect(sandboxPill(page, 'Sandbox ready')).toHaveCount(0);
    await expect(lifecycleNote(page)).toHaveCount(0);
    await expect(conversation(page).getByText(BUILT)).toBeVisible();
    await expect(composer(page)).toBeEnabled();
    await expectNoAccessibilityViolations(page);
    await expectStateFitsNarrowScreen(page, 'Sandbox expired', 'The sandbox has expired');
    // The chat still names the lost sandbox; the control center says the sandbox server does not report it.
    expect(await listedSandbox(admin, chatId)).toMatchObject({ sandboxId: lost, lifecycle: 'running', runtimeState: null, snapshot: null });

    // Nothing was saved: the next message runs in a new sandbox with an empty workspace. The conversation is kept.
    await sendAndSeeSandboxStart(page, 'Say hello.', 1);
    await openFiles(page);
    await expect(workspace(page).getByRole('button', { name: 'index.html' })).toHaveCount(0);
    const replaced = await listedSandbox(admin, chatId);
    expect(replaced).toMatchObject({ lifecycle: 'running', runtimeState: 'Running' });
    expect(replaced?.sandboxId).not.toBe(lost);

    // The same loss when a copy was saved before it: the agent builds the page again and an administrator saves the workspace.
    await composer(page).fill(`${BUILD} Build the page again.`);
    await sendButton(page).click();
    await expectBuilt(page, 2);
    await expectBuiltFile(page);
    expect((await admin.request.post(`/api/admin/sandboxes/${chatId}/snapshot`)).status()).toBe(200);
    const lostAgain = await removeContainersOf(admin, chatId);
    expect(lostAgain).toBe(replaced?.sandboxId);
    await expect(sandboxPill(page, 'Sandbox expired')).toBeVisible();
    // The next message starts from the saved copy: the file is back, although no build prompt was sent.
    await sendAndSeeSandboxStart(page, 'Say hello again.', 2);
    await expectBuiltFile(page);
    const turns = (await (await page.request.get(`/api/chats/${chatId}/turns`)).json()) as Array<{ status: string; sandboxCreated: boolean | null }>;
    expect(turns.map((turn) => [turn.status, turn.sandboxCreated])).toEqual([
      ['completed', true],
      ['completed', true],
      ['completed', false],
      ['completed', true],
    ]);
  } finally {
    await admin.close();
  }
});

test('an administrator saves, stops and deletes a user\u2019s real sandbox from the Overview, the user sees each state without a reload, and the chat goes on after the stop', async ({ page, browser }) => {
  test.setTimeout(420_000);
  const user = await signInAsNewUser(page);
  const chatId = await buildPage(page);
  const short = chatId.slice(0, 8);

  const adminContext = await browser.newContext();
  const admin = await adminContext.newPage();
  try {
    await signInAsAdmin(admin);
    expect(await snapshotsAvailable(adminContext), 'object storage must be configured: without it saving and stopping are refused').toBe(true);
    const first = await listedSandbox(adminContext, chatId);
    expect(first?.sandboxId).toMatch(SANDBOX_ID);
    const sandboxes = admin.getByRole('group', { name: 'Sandboxes' });
    const row = sandboxes.getByRole('row', { name: new RegExp(user.email) });
    const manage = row.getByRole('button', { name: `Manage the sandbox of chat ${short}` });
    const choose = async (item: string): Promise<void> => {
      await manage.click();
      await admin.getByRole('menuitem', { name: item }).click();
    };
    await expect(row).toContainText(short);
    await expect(row).toContainText('Running');
    await expect(row).toContainText('Not saved');

    // 1. Save workspace: done at once, without a question, and the sandbox stays.
    await choose('Save workspace');
    await expect(admin.getByText(new RegExp(`^The workspace of chat ${short} was saved \\(version 1, .+\\)\\. Its sandbox is still running\\.$`))).toBeVisible();
    await expect(admin.getByRole('alertdialog')).toHaveCount(0);
    await expect(row).toContainText('Version 1');
    await expect(row).toContainText('(admin)');
    await expect(row).toContainText('Running');
    expect(await listedSandbox(adminContext, chatId)).toMatchObject({ sandboxId: first?.sandboxId, lifecycle: 'running', snapshot: { version: 1, reason: 'admin' } });
    await expect(sandboxPill(page, 'Sandbox ready')).toBeVisible();

    // 2. Save and stop: says what is lost and what comes back; cancelling changes nothing.
    await choose('Save and stop');
    const stopDialog = admin.getByRole('alertdialog', { name: `Stop the sandbox of chat ${short} of ${user.email}?` });
    await expect(stopDialog).toContainText('Its files are saved first, and the sandbox is removed only after the saved copy was checked.');
    await expect(stopDialog).toContainText('Everything running in it is lost: processes, a served preview and the agent\u2019s session.');
    await expect(stopDialog).toContainText('The files come back in a new sandbox on the chat\u2019s next turn.');
    await expectNoAccessibilityViolations(admin);
    await expectFitsNarrowScreen(admin, async () => {
      await expect(stopDialog).toBeVisible();
    });
    await stopDialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(stopDialog).toHaveCount(0);
    expect(await listedSandbox(adminContext, chatId)).toMatchObject({ sandboxId: first?.sandboxId, lifecycle: 'running', snapshot: { version: 1 } });

    await choose('Save and stop');
    await stopDialog.getByRole('button', { name: 'Save and stop' }).click();
    await expect(admin.getByText(`The workspace of chat ${short} was saved (version 2) and its sandbox was removed.`)).toBeVisible();
    await expect(stopDialog).toHaveCount(0);
    await expect(row).toContainText('Stopped, workspace saved');
    await expect(row).toContainText('Version 2');
    await expect(row).toContainText('This chat has no sandbox, only a saved workspace.');
    await manage.click();
    for (const item of ['Save workspace', 'Save and stop', 'Delete without saving']) await expect(admin.getByRole('menuitem', { name: item })).toBeDisabled();
    await admin.keyboard.press('Escape');
    expect(await listedSandbox(adminContext, chatId)).toMatchObject({ sandboxId: null, lifecycle: 'stopped', snapshot: { version: 2, reason: 'admin' }, error: null });
    await expectNoAccessibilityViolations(admin);
    await expectFitsNarrowScreen(admin);

    // The user's open page follows, and the chat goes on with its files.
    await expectStoppedState(page);
    await sendAndSeeSandboxStart(page, 'Say hello.', 1);
    await expect(lifecycleNote(page)).toHaveCount(0);
    await expectBuiltFile(page);

    // 3. Delete without saving: asks first and says what is kept. A copy was saved, so the chat is left stopped, not empty.
    await expect(row).toContainText('Running', { timeout: 30_000 });
    await expect(manage).toBeEnabled();
    await choose('Delete without saving');
    const deleteDialog = admin.getByRole('alertdialog', { name: `Delete the sandbox of chat ${short} of ${user.email} without saving?` });
    await expect(deleteDialog).toContainText('The sandbox is removed now and nothing is saved.');
    await expect(deleteDialog).toContainText('that saved copy is kept');
    await expect(deleteDialog).toContainText('The conversation itself is kept.');
    await expectNoAccessibilityViolations(admin);
    await expectFitsNarrowScreen(admin, async () => {
      await expect(deleteDialog).toBeVisible();
    });
    await deleteDialog.getByRole('button', { name: 'Delete without saving' }).click();
    await expect(admin.getByText(`The sandbox of chat ${short} was deleted without saving.`)).toBeVisible();
    await expect(row).toContainText('Stopped, workspace saved');
    expect(await listedSandbox(adminContext, chatId)).toMatchObject({ sandboxId: null, lifecycle: 'stopped', snapshot: { version: 2 } });
    await expect(sandboxPill(page, STOPPED)).toBeVisible();
    await expect(conversation(page).getByText(REPLY)).toBeVisible();

    // Each of the three is in the audit log, with the chat and an outcome.
    await openAdminScreen(admin, 'Limits & Security');
    const audit = admin.getByRole('group', { name: 'Audit log' });
    for (const action of ['sandbox_snapshot', 'sandbox_stop', 'sandbox_delete']) {
      const entry = audit.getByRole('row', { name: new RegExp(action) }).first();
      await expect(entry).toContainText(chatId);
      await expect(entry).toContainText('"outcome":"ok"');
    }
  } finally {
    await adminContext.close();
  }
});

// Last in this file on purpose: it fails while the page says what the test above shows to be untrue, and a failure skips what follows it.
test('a chat whose sandbox was lost after its workspace was saved is not told that its files are gone', async ({ page, browser }) => {
  test.setTimeout(300_000);
  await signInAsNewUser(page);
  const admin = await newAdminContext(browser);
  try {
    const chatId = await buildPage(page);
    expect((await admin.request.post(`/api/admin/sandboxes/${chatId}/snapshot`)).status()).toBe(200);
    await removeContainersOf(admin, chatId);
    // Gone, and seen to be gone: the framed preview is taken away and the sandbox is no longer called ready.
    await expect(page.locator('iframe[title="Application preview"]')).toHaveCount(0);
    await expect(sandboxPill(page, 'Sandbox ready')).toHaveCount(0);
    expect(await listedSandbox(admin, chatId)).toMatchObject({ lifecycle: 'running', runtimeState: null, snapshot: { version: 1, reason: 'admin' } });
    // The next message will start from the saved copy, so neither tab may say that it starts empty.
    for (const tab of ['Preview', 'Files']) {
      await page.getByRole('tab', { name: tab }).click();
      await expect(workspace(page).locator('[aria-busy=true]')).toHaveCount(0);
      await expect.soft(workspace(page), `the ${tab} tab, while a saved copy of the workspace exists`).not.toContainText('empty workspace');
      await expect.soft(workspace(page), `the ${tab} tab, while a saved copy of the workspace exists`).not.toContainText('not carried over');
    }
  } finally {
    await admin.close();
  }
});
