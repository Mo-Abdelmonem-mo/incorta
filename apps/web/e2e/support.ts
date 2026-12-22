import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, type BrowserContext, expect, type Locator, type Page } from '@playwright/test';

/** Markers understood by the scripted provider (apps/api/test/support/scripted-provider.ts). */
export const BUILD = 'SCRIPT-BUILD';
export const SLOW = 'SCRIPT-SLOW';
export const ASK = 'SCRIPT-ASK';
export const FAIL = 'SCRIPT-FAIL';
export const DOWN = 'SCRIPT-DOWN';
export const WHO = 'SCRIPT-WHO';
export const REPLY = 'Hello from the scripted provider.';
/** What the scripted provider answers a `WHO` prompt with: the model it was asked for and the endpoint the request arrived on. */
export const whoAnswered = (model: string, path: string): string => `Answered as ${model} on ${path}.`;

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

/**
 * WCAG 2.x A and AA rules that axe can check automatically, on the app's own markup. It waits
 * for transitions to end first: a button that has just been enabled again is still half
 * transparent for a moment, and axe would judge that colour. Endless animations are not waited for.
 */
export async function expectNoAccessibilityViolations(page: Page): Promise<void> {
  await page.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== 'running' || animation.effect?.getComputedTiming().iterations === Infinity));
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
 * that was shown once and replaces it, which the API demands before anything else. Done through the API, so a test starts in the workspace; the sign-in
 * page itself has its own tests.
 */
export async function signInAsNewUser(page: Page): Promise<{ email: string; password: string }> {
  const email = `user-${crypto.randomUUID()}@example.test`;
  const asAdmin = await page.request.post('/api/session/sign-in', { data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
  expect(asAdmin.status()).toBe(200);
  const created = await page.request.post('/api/admin/users', { data: { email } });
  expect(created.status()).toBe(201);
  const issued = ((await created.json()) as { password: string }).password;
  return { email, password: await signInWithIssuedPassword(page, email, issued) };
}

/** Signs in with a password an administrator handed out and replaces it, through the API. Returns the new one. */
export async function signInWithIssuedPassword(page: Page, email: string, issued: string): Promise<string> {
  expect((await page.request.post('/api/session/sign-in', { data: { email, password: issued } })).status()).toBe(200);
  const password = `canary-${crypto.randomUUID()}`;
  expect((await page.request.put('/api/session/password', { data: { currentPassword: issued, newPassword: password } })).status()).toBe(204);
  return password;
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
export async function openAdminScreen(page: Page, name: 'Overview' | 'Agents & Models' | 'Providers & API Keys' | 'Model Routing' | 'Skills' | 'Playground' | 'Users' | 'Limits & Security'): Promise<void> {
  await page.getByRole('navigation', { name: 'Control Center' }).getByRole('link', { name }).click();
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
}

/** The sandbox state as the chat's header says it, in words. */
export const sandboxPill = (page: Page, label: string): Locator => page.getByRole('status').filter({ hasText: label });

/**
 * The page as it is now on a phone-sized screen: nothing is wider than the screen, and the
 * accessibility check passes there too. The layout follows the new width a render later, so
 * the check waits; an overflow that stays fails it. The wide screen is put back afterwards.
 */
export async function expectFitsNarrowScreen(page: Page, whileNarrow: () => Promise<void> = () => Promise.resolve()): Promise<void> {
  await page.setViewportSize({ width: 390, height: 844 });
  await whileNarrow();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expectNoAccessibilityViolations(page);
  await page.setViewportSize({ width: 1440, height: 900 });
}

/** A second browser signed in as the synthetic administrator, through the API. The caller closes it. */
export async function newAdminContext(browser: Browser): Promise<BrowserContext> {
  const context = await browser.newContext();
  expect((await context.request.post('/api/session/sign-in', { data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } })).status()).toBe(200);
  return context;
}

/** One chat's row in the administrator's list of sandboxes, as the API gives it. */
export interface ListedSandbox {
  chatId: string | null;
  sandboxId: string | null;
  lifecycle: 'running' | 'saving' | 'stopped' | 'warm';
  runtimeState: string | null;
  snapshot: { version: number; reason: string } | null;
  error: string | null;
}

/** What the control center knows of a chat's sandbox; undefined when the chat has neither a sandbox nor a saved workspace. */
export async function listedSandbox(admin: BrowserContext, chatId: string): Promise<ListedSandbox | undefined> {
  const response = await admin.request.get('/api/admin/sandboxes');
  expect(response.status()).toBe(200);
  const { sandboxes } = (await response.json()) as { sandboxes: ListedSandbox[] };
  return sandboxes.find((sandbox) => sandbox.chatId === chatId);
}

/** Whether this deployment can save a workspace at all: without object storage nothing is ever stopped with its files kept. */
export async function snapshotsAvailable(admin: BrowserContext): Promise<boolean> {
  return ((await (await admin.request.get('/api/admin/sandboxes')).json()) as { snapshotsAvailable: boolean }).snapshotsAvailable;
}

/**
 * Changes how long a sandbox may sit unused before the application saves and stops it, on the
 * browser-test server only (its control port, see apps/api/test/support/browser-test-server.ts),
 * and returns the value it replaced. The application's own timer still does the stopping.
 */
export async function setIdleStopSeconds(seconds: number): Promise<number> {
  const port = process.env['BROWSER_TEST_CONTROL_PORT'] ?? '3902';
  const response = await fetch(`http://127.0.0.1:${port}/idle-stop-seconds/${String(seconds)}`, { method: 'PUT' });
  expect(response.status).toBe(200);
  return ((await response.json()) as { previous: number }).previous;
}

/** A real 1x1 PNG: the server decides what an attachment is from its bytes. */
export const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
