import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';

/** Markers understood by the scripted provider (apps/api/test/support/scripted-provider.ts). */
const BUILD = 'SCRIPT-BUILD';
const SLOW = 'SCRIPT-SLOW';
const ASK = 'SCRIPT-ASK';
const REPLY = 'Hello from the scripted provider.';

const SHOTS = fileURLToPath(new URL('../../../docs/screenshots/', import.meta.url));
mkdirSync(SHOTS, { recursive: true });
/** Screenshots are rewritten only when asked for (`SCREENSHOTS=1`), so a test run leaves the tree clean. */
const shot = async (page: Page, name: string): Promise<void> => {
  if (process.env['SCREENSHOTS'] === '1') await page.screenshot({ path: `${SHOTS}${name}.png` });
};

/** WCAG 2.x A and AA rules that axe can check automatically, on the app's own markup. */
async function expectNoAccessibilityViolations(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .exclude('iframe')
    .analyze();
  expect(violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(' ')).join(' | ')}`)).toEqual([]);
}

const composer = (page: Page) => page.getByRole('textbox', { name: 'Message' });
const conversation = (page: Page) => page.getByRole('log', { name: 'Conversation' });

/** Starts a chat from the new-chat screen and returns its id. */
async function startChat(page: Page, prompt: string): Promise<string> {
  await page.goto('/');
  await composer(page).fill(prompt);
  await page.getByRole('button', { name: 'Send message' }).click();
  await page.waitForURL(/\/c\/[0-9a-f-]{36}$/);
  return page.url().split('/c/')[1] ?? '';
}

/** Deletes the first chat in the sidebar. */
async function deleteFirstChat(page: Page): Promise<void> {
  const chats = page.getByRole('navigation', { name: 'Chats' }).locator('a[href^="/c/"]');
  const before = await chats.count();
  await page.getByRole('button', { name: /^Actions for / }).first().click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Delete chat' }).click();
  await expect(chats).toHaveCount(before - 1);
}

test.describe.configure({ mode: 'serial' });

// Every test is a new visitor. Deleting its chats removes their sandboxes, so nothing is left running.
test.afterEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  const chats = page.getByRole('navigation', { name: 'Chats' }).locator('a[href^="/c/"]');
  await expect(page.getByRole('navigation', { name: 'Chats' }).getByRole('link', { name: 'New chat' })).toBeVisible();
  await page.waitForLoadState('networkidle');
  while ((await chats.count()) > 0) await deleteFirstChat(page);
  // The API removes a sandbox just after it answers; give it time before the servers stop.
  await page.waitForTimeout(6000);
});

test('builds a page: reasoning, tool calls, files, viewer and live preview', async ({ page, context }) => {
  // Every request the browser makes, with the headers it really sent (cookies included).
  const sent: Array<Promise<{ url: string; cookie: string | undefined }>> = [];
  page.on('request', (request) => {
    sent.push(request.allHeaders().then((headers) => ({ url: request.url(), cookie: headers['cookie'] }), () => ({ url: request.url(), cookie: undefined })));
  });

  await page.goto('/');
  await expect(page.getByRole('combobox', { name: 'Agent' })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Model' })).toBeVisible();
  await shot(page, '01-new-chat');
  await expectNoAccessibilityViolations(page);

  await startChat(page, `${BUILD} Build me a page.`);
  await expect(page.getByRole('status').filter({ hasText: /Sandbox (starting|ready)/ })).toBeVisible();

  const log = conversation(page);
  await expect(log.getByText('The page is being served on port 8080.')).toBeVisible();
  await expect(log.locator('[data-slot=collapsible-trigger]').filter({ hasText: /write/i })).toContainText('Done');
  await expect(log.locator('[data-slot=collapsible-trigger]').filter({ hasText: /bash/i })).toContainText('Done');
  await expect(log.getByText(/Thought|Thinking|Reasoning/i).first()).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Sandbox ready' })).toBeVisible();

  // The live preview is the page the agent wrote, framed from another site, without the session.
  const preview = page.frameLocator('iframe[title="Application preview"]');
  await expect(preview.getByRole('heading', { name: 'Built by the scripted provider' })).toBeVisible();
  const frame = page.locator('iframe[title="Application preview"]');
  expect(await frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms allow-popups');
  expect(await frame.getAttribute('src')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
  // The agent's page asks the app's API for the user's chats, with credentials.
  const previewFrame = page.frames().find((candidate) => candidate.url().startsWith('http://127.0.0.1:'));
  const appOrigin = new URL(page.url()).origin;
  const stolen = await previewFrame?.evaluate(
    (url) => fetch(url, { credentials: 'include' }).then(async (response) => `answered ${String(response.status)} ${await response.text()}`, () => 'refused'),
    `${appOrigin}/api/chats`,
  );
  expect(stolen).toBe('refused');

  const requests = await Promise.all(sent);
  // The check can see cookies: the app's own API requests carry the session.
  expect(requests.some((request) => request.url.startsWith(`${appOrigin}/api/`) && request.cookie !== undefined)).toBe(true);
  // Nothing sent to the agent's page carried a cookie, and the page's own request to the API carried none.
  const toPreview = requests.filter((request) => request.url.startsWith('http://127.0.0.1:'));
  expect(toPreview.length).toBeGreaterThan(0);
  expect(toPreview.filter((request) => request.cookie !== undefined)).toEqual([]);
  expect(requests.filter((request) => request.url === `${appOrigin}/api/chats` && request.cookie === undefined).length).toBeGreaterThan(0);
  expect((await context.cookies()).filter((cookie) => cookie.domain !== 'localhost')).toEqual([]);
  await shot(page, '02-turn-with-tools-and-preview');
  await expectNoAccessibilityViolations(page);

  // Files: the tree and the read-only viewer.
  await page.getByRole('tab', { name: 'Files' }).click();
  await page.getByRole('button', { name: 'index.html' }).click();
  await expect(page.getByRole('region', { name: 'File index.html' })).toContainText('<h1>Built by the scripted provider</h1>');
  await shot(page, '03-files-and-viewer');
  await expectNoAccessibilityViolations(page);

  // Everything is still there after a reload: it is stored, not held in the page.
  await page.reload();
  await expect(conversation(page).getByText('The page is being served on port 8080.')).toBeVisible();
  await expect(conversation(page).getByText(`${BUILD} Build me a page.`)).toBeVisible();
});

test('stops a turn and keeps the partial answer', async ({ page }) => {
  await startChat(page, `${SLOW} Take your time.`);
  const log = conversation(page);
  await expect(log.getByText(REPLY).first()).toBeVisible();
  await shot(page, '04-streaming');
  await page.getByRole('button', { name: 'Stop the turn' }).click();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();

  const kept = (await log.locator('.is-assistant').last().innerText()).split(REPLY).length - 1;
  expect(kept).toBeGreaterThan(0);
  expect(kept).toBeLessThan(40);
  await page.reload();
  await expect(conversation(page).locator('.is-assistant').last()).toContainText(REPLY);
  await shot(page, '05-stopped');
});

test('resumes a running turn after a refresh, without repeating text', async ({ page }) => {
  await startChat(page, `${SLOW} Take your time.`);
  await expect(conversation(page).getByText(REPLY).first()).toBeVisible();
  await page.reload();
  // Still running after the reload: the stop button is back.
  await expect(page.getByRole('button', { name: 'Stop the turn' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible({ timeout: 120_000 });
  const answer = await conversation(page).locator('.is-assistant').last().innerText();
  expect(answer.split(REPLY).length - 1).toBe(40);
});

test('shows an agent question inline and continues with the answer', async ({ page }) => {
  await startChat(page, `${ASK} Pick a colour.`);
  const question = page.getByRole('form', { name: 'Agent question' });
  await expect(question).toContainText('Which colour should the button be?');
  await shot(page, '06-agent-question');
  await expectNoAccessibilityViolations(page);

  // The question survives a refresh while the turn waits.
  await page.reload();
  await expect(question).toContainText('Which colour should the button be?');
  await question.getByLabel('Blue').check();
  await question.getByRole('button', { name: 'Answer', exact: true }).click();
  await expect(conversation(page).getByText('Thanks, noted.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
  await shot(page, '07-question-answered');
});

test('attaches a file to a message and finds it in the workspace', async ({ page }) => {
  await page.goto('/');
  await composer(page).fill('Read my notes.');
  await page.locator('input[type=file][multiple]').setInputFiles({ name: 'brief notes.txt', mimeType: 'text/plain', buffer: Buffer.from('the brief') });
  await expect(page.getByRole('list', { name: 'Attached files' })).toContainText('brief notes.txt');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(conversation(page).getByText(REPLY)).toBeVisible();
  await expect(conversation(page).locator('.is-user')).toContainText('brief notes.txt');

  await page.getByRole('tab', { name: 'Files' }).click();
  await page.getByRole('button', { name: '.attachments' }).click();
  await page.getByRole('button', { name: /brief notes\.txt$/ }).click();
  await expect(page.getByRole('region', { name: /File \.attachments\// })).toContainText('the brief');
  await shot(page, '08-attachment');
});

test('works on a narrow screen and from the keyboard', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(composer(page)).toBeVisible();
  // Nothing is wider than the screen.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await shot(page, '10-narrow-new-chat');

  // The chat list opens on demand.
  await page.getByRole('button', { name: 'Open chat list' }).click();
  await expect(page.getByRole('navigation', { name: 'Chats' }).getByRole('link', { name: 'New chat' })).toBeVisible();
  await shot(page, '11-narrow-chat-list');
  await expectNoAccessibilityViolations(page);
  await page.keyboard.press('Escape');

  // Keyboard: the first stop is the skip link, and a message can be sent without a pointer.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await expect(composer(page)).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to the conversation' })).toBeFocused();
  await composer(page).focus();
  await page.keyboard.type('Say hello.');
  await page.keyboard.press('Enter');
  await expect(conversation(page).getByText(REPLY)).toBeVisible();
});

test('renames and deletes chats, and keeps them from another visitor', async ({ page, browser }) => {
  const chatId = await startChat(page, 'Say hello.');
  await expect(conversation(page).getByText(REPLY)).toBeVisible();

  const other = await browser.newContext();
  const stranger = await other.newPage();
  await stranger.goto(`/c/${chatId}`);
  await expect(stranger.getByText('Chat not found')).toBeVisible();
  await expect(stranger.getByRole('navigation', { name: 'Chats' }).locator('a[href^="/c/"]')).toHaveCount(0);
  await other.close();

  await page.getByRole('button', { name: 'Actions for Say hello.' }).first().click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await page.getByRole('textbox', { name: 'Name' }).fill('Greeting');
  await page.getByRole('button', { name: 'Rename' }).click();
  await expect(page.getByRole('navigation', { name: 'Chats' }).getByRole('link', { name: /Greeting/ })).toBeVisible();
  await shot(page, '09-sidebar');

  await deleteFirstChat(page);
  await expect(page.getByRole('navigation', { name: 'Chats' }).locator('a[href^="/c/"]')).toHaveCount(0);
});
