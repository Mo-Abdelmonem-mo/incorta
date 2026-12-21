import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page } from '@playwright/test';

/** Markers understood by the scripted provider (apps/api/test/support/scripted-provider.ts). */
export const BUILD = 'SCRIPT-BUILD';
export const SLOW = 'SCRIPT-SLOW';
export const ASK = 'SCRIPT-ASK';
export const FAIL = 'SCRIPT-FAIL';
export const DOWN = 'SCRIPT-DOWN';
export const REPLY = 'Hello from the scripted provider.';

/**
 * The administrator the browser-test server creates (apps/api/test/support/browser-test-server.ts).
 * Synthetic values that exist only in the test database.
 */
export const ADMIN_EMAIL = 'admin@example.test';
export const ADMIN_PASSWORD = 'a synthetic test password';

const SHOTS = fileURLToPath(new URL('../../../docs/screenshots/', import.meta.url));
mkdirSync(SHOTS, { recursive: true });
/** Screenshots are rewritten only when asked for (`SCREENSHOTS=1`), so a test run leaves the tree clean. */
export const shot = async (page: Page, name: string, mask: Locator[] = []): Promise<void> => {
  // `mask` covers what must not end up in a committed picture, a password shown once for example.
  if (process.env['SCREENSHOTS'] === '1') await page.screenshot({ path: `${SHOTS}${name}.png`, mask, maskColor: '#241C55' });
};

/** WCAG 2.x A and AA rules that axe can check automatically, on the app's own markup. */
export async function expectNoAccessibilityViolations(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .exclude('iframe')
    .analyze();
  expect(violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(' ')).join(' | ')}`)).toEqual([]);
}

export const composer = (page: Page): Locator => page.getByRole('textbox', { name: 'Message' });
export const conversation = (page: Page): Locator => page.getByRole('log', { name: 'Conversation' });
export const sidebarChats = (page: Page): Locator => page.getByRole('navigation', { name: 'Chats' }).locator('a[href^="/c/"]');
/** The line under a finished answer that says what the turn took. */
export const usageLine = (page: Page): Locator => conversation(page).locator('[data-slot=turn-usage]');

/** Starts a chat from the new-chat screen and returns its id. */
export async function startChat(page: Page, prompt: string): Promise<string> {
  await page.goto('/');
  await composer(page).fill(prompt);
  await page.getByRole('button', { name: 'Send message' }).click();
  await page.waitForURL(/\/c\/[0-9a-f-]{36}$/);
  return page.url().split('/c/')[1] ?? '';
}

/** Deletes the first chat in the sidebar. */
export async function deleteFirstChat(page: Page): Promise<void> {
  const chats = sidebarChats(page);
  const before = await chats.count();
  await page.getByRole('button', { name: /^Actions for / }).first().click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Delete chat' }).click();
  await expect(chats).toHaveCount(before - 1);
}

/**
 * Deletes every chat the page's account lists, which removes their sandboxes, so nothing is
 * left running. Waits afterwards only when something was deleted.
 */
export async function deleteAllChats(page: Page): Promise<void> {
  // A test that ended signed out has nothing this page can list or delete.
  if ((await page.request.post('/api/session')).status() === 401) return;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: 'Chats' }).getByRole('link', { name: 'New chat' })).toBeVisible();
  await page.waitForLoadState('networkidle');
  const chats = sidebarChats(page);
  const found = await chats.count();
  while ((await chats.count()) > 0) await deleteFirstChat(page);
  // The API removes a sandbox just after it answers; give it time before the servers stop.
  if (found > 0) await page.waitForTimeout(6000);
}

/**
 * Gives the page's browser a session as a regular user made for this test, the way a person
 * gets one: the administrator creates the account, and the user signs in with the password
 * that was shown once. Done through the API, so a test starts in the workspace; the sign-in
 * page itself has its own tests.
 */
export async function signInAsNewUser(page: Page): Promise<{ email: string; password: string }> {
  const email = `user-${crypto.randomUUID()}@example.test`;
  const asAdmin = await page.request.post('/api/session/sign-in', { data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
  expect(asAdmin.status()).toBe(200);
  const created = await page.request.post('/api/admin/users', { data: { email } });
  expect(created.status()).toBe(201);
  const { password } = (await created.json()) as { password: string };
  expect((await page.request.post('/api/session/sign-in', { data: { email, password } })).status()).toBe(200);
  return { email, password };
}

/** Fills the sign-in page, which must be showing, and submits it. */
export async function fillSignIn(page: Page, email: string, password: string): Promise<void> {
  await page.getByLabel('E-mail address').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

/** Opens the control center and signs in as the synthetic administrator. */
export async function signInAsAdmin(page: Page): Promise<void> {
  await page.goto('/admin');
  await fillSignIn(page, ADMIN_EMAIL, ADMIN_PASSWORD);
  await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible();
}

/** Moves to one of the control-center screens through its navigation. */
export async function openAdminScreen(page: Page, name: 'Overview' | 'Agents & Models' | 'Model Routing' | 'Skills' | 'Playground' | 'Users' | 'Limits & Security'): Promise<void> {
  await page.getByRole('navigation', { name: 'Control Center' }).getByRole('link', { name }).click();
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
}

/** A real 1x1 PNG: the server decides what an attachment is from its bytes. */
export const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
