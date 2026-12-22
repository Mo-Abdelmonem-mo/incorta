import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  composer,
  conversation,
  deleteAllChats,
  expectNoAccessibilityViolations,
  openAdminScreen,
  REPLY,
  shot,
  fillSignIn,
  signInAsAdmin,
  signInAsNewUser,
  SLOW,
  startChat,
  usageLine,
} from './support';

/**
 * The control center in a browser, against the real API. The model is the scripted provider,
 * so none of this is evidence of a live provider integration.
 *
 * Settings are shared by every test in the run (and this file runs before the workspace
 * tests), so each test puts back what it changed even when it fails.
 */
test.describe.configure({ mode: 'serial' });

test.afterEach(async ({ page }) => {
  await deleteAllChats(page);
});

/** Records every request the page makes to the control-center API, with the answer's status. */
function watchAdminRequests(page: Page): Array<{ url: string; status: number }> {
  const seen: Array<{ url: string; status: number }> = [];
  page.on('response', (response) => {
    if (new URL(response.url()).pathname.startsWith('/api/admin')) seen.push({ url: response.url(), status: response.status() });
  });
  return seen;
}

/** A playground chat is in no list, so the test removes it (and its sandbox) by id. */
async function deletePlaygroundChat(request: APIRequestContext, chatId: string): Promise<void> {
  expect((await request.delete(`/api/chats/${chatId}`)).status()).toBe(204);
}

test('keeps everything behind one sign-in: no session sees only the form, a user gets the workspace, an administrator the control center', async ({ page }) => {
  const adminRequests = watchAdminRequests(page);
  const signInHeading = page.getByRole('heading', { level: 1, name: 'Sign in' });

  // Without a session every address is the sign-in page, and nothing behind it is asked for.
  for (const path of ['/', '/c/00000000-0000-4000-8000-000000000000', '/admin', '/admin/agents', '/admin/playground', '/admin/users', '/admin/limits']) {
    await page.goto(path);
    await expect(signInHeading).toBeVisible();
    await expect(page.getByRole('navigation')).toHaveCount(0);
  }
  await shot(page, '12-sign-in');
  await expectNoAccessibilityViolations(page);
  await page.waitForLoadState('networkidle');
  expect(adminRequests).toEqual([]);
  expect((await page.request.get('/api/admin/overview')).status()).toBe(401);
  expect((await page.request.get('/api/chats')).status()).toBe(401);
  expect((await page.request.post('/api/chats', { data: { agentId: 'claude-code', modelId: 'claude-sonnet-5-5' } })).status()).toBe(401);

  // An empty form and a wrong password say so next to the field, without saying which part was wrong.
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('alert')).toHaveText('Enter your e-mail address and password.');
  await fillSignIn(page, ADMIN_EMAIL, 'not the password');
  await expect(page.getByRole('alert')).toHaveText('The e-mail address or password is not right.');
  await expect(page.getByLabel('Password', { exact: true })).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByLabel('Password', { exact: true })).toBeFocused();
  await expectNoAccessibilityViolations(page);
  expect(adminRequests).toEqual([]);

  // The password can be shown while typing; the keyboard alone signs in, and the address asked for opens.
  await page.getByLabel('Password', { exact: true }).fill(ADMIN_PASSWORD);
  await page.getByRole('button', { name: 'Show password' }).click();
  await expect(page.getByLabel('Password', { exact: true })).toHaveAttribute('type', 'text');
  await page.getByLabel('Password', { exact: true }).press('Enter');
  await expect(page.getByRole('heading', { level: 1, name: 'Limits & Security' })).toBeVisible();
  await expect(page.getByRole('banner').getByText(ADMIN_EMAIL)).toBeVisible();
  await expect.poll(() => adminRequests.filter((request) => request.status === 200).length).toBeGreaterThan(0);

  // The workspace links to the control center, and belongs to the administrator's account.
  await page.getByRole('link', { name: 'Workspace' }).click();
  await expect(composer(page)).toBeVisible();
  await page.getByRole('link', { name: 'Control Center' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible();

  // Signing out closes everything again.
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(signInHeading).toBeVisible();
  expect((await page.request.get('/api/admin/overview')).status()).toBe(401);

  // An administrator who signs in at the front door starts in the control center.
  await page.goto('/');
  await fillSignIn(page, ADMIN_EMAIL, ADMIN_PASSWORD);
  await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible();
  await expect(page).toHaveURL(/\/admin$/);

  // A regular user gets the workspace, also when the address asks for the control center.
  const user = await signInAsNewUser(page);
  await page.goto('/');
  await expect(composer(page)).toBeVisible();
  adminRequests.length = 0;
  for (const path of ['/admin', '/admin/users']) {
    await page.goto(path);
    await expect(composer(page)).toBeVisible();
    await expect(page).toHaveURL(/\/$/);
  }
  await expect(page.getByRole('link', { name: 'Control Center' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: `Account: ${user.email}` })).toBeVisible();
  await page.waitForLoadState('networkidle');
  // The page asked the admin API for nothing, and the API refuses the user's session.
  expect(adminRequests).toEqual([]);
  expect((await page.request.get('/api/admin/overview')).status()).toBe(403);
  expect((await page.request.get('/api/admin/users')).status()).toBe(403);
  expect((await page.request.post('/api/admin/emergency-stop')).status()).toBe(403);
});

test('fits the sign-in page and every screen on a narrow screen without sideways page scrolling', async ({ page }) => {
  const fitsTheScreen = (): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/admin');
  await expect(page.getByRole('heading', { level: 1, name: 'Sign in' })).toBeVisible();
  expect(await fitsTheScreen()).toBe(true);
  await expectNoAccessibilityViolations(page);
  await signInAsAdmin(page);
  for (const name of ['Overview', 'Agents & Models', 'Playground', 'Users', 'Limits & Security'] as const) {
    await openAdminScreen(page, name);
    await page.waitForLoadState('networkidle');
    expect(await fitsTheScreen(), name).toBe(true);
  }
  await shot(page, '26-admin-narrow-limits');
  await expectNoAccessibilityViolations(page);
});

test('keeps its light colours on a computer that is set to dark mode', async ({ page }) => {
  const field = page.getByLabel('E-mail address');
  const colour = (): Promise<string> => field.evaluate((input) => getComputedStyle(input).backgroundColor);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  const light = await colour();
  await page.emulateMedia({ colorScheme: 'dark' });
  expect(await colour()).toBe(light);
  await expectNoAccessibilityViolations(page);
});

test('scrolls the content of a long screen, never the page around it', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await signInAsAdmin(page);
  for (const name of [
    'Overview',
    'Agents & Models',
    'Providers & API Keys',
    'Model Routing',
    'Skills',
    'Playground',
    'Users',
    'Limits & Security',
  ] as const) {
    await openAdminScreen(page, name);
    await page.waitForLoadState('networkidle');
    const extra = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
    expect.soft(extra, `${name}: pixels the page itself can scroll`).toBeLessThanOrEqual(0);
  }
  // The row of screens may scroll sideways on a narrow window, but never up and down.
  const row = page.locator('[data-slot="admin-nav"]');
  expect(await row.evaluate((nav) => getComputedStyle(nav).overflowY)).toBe('hidden');
  // The content is longer than the window, so there was something to scroll.
  expect(await page.getByRole('main').evaluate((main) => main.scrollHeight > main.clientHeight)).toBe(true);
});

test('shows real usage on the four screens after scripted turns, and saves a tighter limit', async ({ page }) => {
  test.setTimeout(360_000);
  await signInAsAdmin(page);
  let playgroundChat: string | undefined;
  const limitsBefore = ((await (await page.request.get('/api/admin/limits')).json()) as { limits: unknown }).limits;
  try {
    // One ordinary turn, so the screens have something real to show.
    await startChat(page, 'Say hello.');
    await expect(conversation(page).getByText(REPLY)).toBeVisible();
    await expect(usageLine(page)).toContainText(/Worked for \d/);
    await expect(usageLine(page)).toContainText('Tokens as reported: input 12, cache read 0, cache write 0, output 7');

    // 1. Overview.
    await page.getByRole('link', { name: 'Control Center' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible();
    const budgets = page.getByRole('group', { name: 'Provider budgets' });
    await expect(budgets.getByRole('row', { name: /Anthropic/ })).toContainText('$0.5000');
    await expect(budgets.getByRole('row', { name: /Anthropic/ })).toContainText('$500.00');
    await expect(page.getByText('Reservation accounting, not a provider invoice', { exact: false })).toBeVisible();
    for (const label of ['Estimated from reported tokens', 'Reported by the agent', 'Charged against limits (reservation accounting)']) {
      await expect(page.getByText(label, { exact: true })).toBeVisible();
    }
    await expect(page.getByText('Tokens, as reported by the agent')).toBeVisible();
    const latency = page.getByRole('group', { name: 'Latency' });
    await expect(latency.getByRole('row', { name: /Sandbox cold start/ })).toContainText(/\d s|\d ms/);
    // No turn has reattached to a sandbox yet: a dash, not a zero.
    await expect(latency.getByRole('row', { name: /Sandbox warm reattach/ })).toContainText('\u2014');
    await expect(page.getByRole('group', { name: 'Usage by model' }).getByRole('row', { name: /Claude Code \u00b7 Claude Sonnet 5\.5/ })).toBeVisible();
    await expect(page.getByRole('group', { name: 'Active turns' })).toContainText('No turn is running.');
    const recent = page.getByRole('group', { name: 'Recent turns' });
    await expect(recent.getByRole('row').nth(1)).toContainText('Completed');
    await expect(recent.getByRole('row').nth(1)).toContainText('12 / 7');
    // Nothing a user or a model wrote is on this screen.
    await expect(page.getByRole('main')).not.toContainText(REPLY);
    await expect(page.getByRole('main')).not.toContainText('Say hello.');
    await shot(page, '13-admin-overview');
    await expectNoAccessibilityViolations(page);

    // 2. Agents & Models.
    await openAdminScreen(page, 'Agents & Models');
    const access = page.getByRole('group', { name: 'Which agent may run which model' });
    await expect(access.getByRole('switch', { name: 'Claude Sonnet 5.5 with Claude Code' })).toBeChecked();
    await expect(access.getByRole('row', { name: /GPT-5\.6/ })).toContainText('Not supported');
    await expect(page.getByText(/Pricing version \d{4}-\d{2}-\d{2}/)).toBeVisible();
    await shot(page, '14-admin-agents-models');
    await expectNoAccessibilityViolations(page);
    // The tabs work from the keyboard.
    await page.getByRole('tab', { name: 'Models' }).focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('tab', { name: 'Providers' })).toHaveAttribute('aria-selected', 'true');
    const providers = page.getByRole('group', { name: 'Providers' });
    await expect(providers.getByRole('row', { name: /Anthropic/ })).toContainText('ANTHROPIC_API_KEY');
    await expect(providers.getByRole('row', { name: /Anthropic/ })).toContainText('Present');
    await expect(providers.getByRole('row', { name: /Anthropic/ })).toContainText('api.anthropic.com');
    await expect(providers.getByRole('row', { name: /Anthropic/ })).toContainText('/v1/messages');
    await expect(providers.getByRole('row', { name: /OpenAI/ })).toContainText('Missing');
    // A reference and a state, never a value.
    await expect(page.getByRole('main')).not.toContainText('canary');
    await expectNoAccessibilityViolations(page);
    await page.getByRole('tab', { name: 'Profiles' }).click();
    await expect(page.getByRole('combobox', { name: 'Fast' })).toContainText('Claude Code \u00b7 Claude Haiku 5.5');
    await expect(page.getByText('Unavailable to users: its provider is not configured.').first()).toBeVisible();
    await expectNoAccessibilityViolations(page);
    await page.getByRole('tab', { name: 'Prompts' }).click();
    await expect(page.getByRole('heading', { name: 'Prompt versions' })).toBeVisible();
    await expectNoAccessibilityViolations(page);

    // 3. Playground: a run is an ordinary chat of the administrator's, driven by the same components.
    await openAdminScreen(page, 'Playground');
    await expect(page.getByText('Each run is a real turn', { exact: false })).toBeVisible();
    await expect(page.getByText('not directly comparable', { exact: false })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Agent' })).toContainText('Claude Code');
    await expect(page.getByRole('combobox', { name: 'Prompt version' })).toContainText('Active version');
    const created = page.waitForResponse((response) => response.url().endsWith('/api/admin/playground') && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Start run' }).click();
    playgroundChat = ((await (await created).json()) as { id: string }).id;
    await composer(page).fill('Say hello.');
    await page.getByRole('button', { name: 'Send message' }).click();
    await expect(conversation(page).getByText(REPLY)).toBeVisible();
    const runs = page.getByRole('group', { name: 'Playground runs' });
    await expect(runs.getByRole('row').nth(1)).toContainText('Completed');
    await expect(runs.getByRole('row').nth(1)).toContainText('Claude Code \u00b7 Claude Sonnet 5.5');
    await expect(runs.getByRole('row').nth(1)).toContainText('None');
    await expect(runs.getByRole('row')).toHaveCount(2);
    await shot(page, '15-admin-playground');
    await expectNoAccessibilityViolations(page);

    // 4. Limits & Security.
    await openAdminScreen(page, 'Limits & Security');
    await expect(page.getByText('New turns are allowed')).toBeVisible();
    await expect(page.getByLabel('Anthropic spending limit (USD)')).toHaveValue('500');
    await expect(page.getByLabel('Reservation per turn (USD)')).toHaveValue('0.5');
    await expect(page.getByText('Host limit: at most $500.00.', { exact: false })).toBeVisible();
    const audit = page.getByRole('group', { name: 'Audit log' });
    await expect(audit.getByRole('row', { name: /playground_started/ }).first()).toContainText(ADMIN_EMAIL);
    await expect(audit.getByRole('row', { name: /sign_in/ }).first()).toBeVisible();
    await shot(page, '16-admin-limits-security');
    await expectNoAccessibilityViolations(page);

    // Looser than the host allows: refused next to the field, and nothing is sent.
    await page.getByLabel('Anthropic spending limit (USD)').fill('501');
    await page.getByLabel('Reservation per turn (USD)').fill('0.1');
    await page.getByRole('button', { name: 'Save limits' }).click();
    await expect(page.getByLabel('Anthropic spending limit (USD)')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByText("At most $500.00, the host's limit.")).toBeVisible();
    await expect(page.getByText("At least $0.5000, the host's reservation.")).toBeVisible();
    await expectNoAccessibilityViolations(page);
    // Tighter is saved and recorded.
    await page.getByLabel('Anthropic spending limit (USD)').fill('400');
    await page.getByLabel('Reservation per turn (USD)').fill('0.5');
    await page.getByLabel('Turns running at once').fill('3');
    await page.getByRole('button', { name: 'Save limits' }).click();
    await expect(page.getByText('The limits were saved.', { exact: false })).toBeVisible();
    await expect(audit.getByRole('row', { name: /limits_changed/ }).first()).toContainText('400000000');
    await page.reload();
    await expect(page.getByLabel('Anthropic spending limit (USD)')).toHaveValue('400');
    await expect(page.getByLabel('Turns running at once')).toHaveValue('3');
  } finally {
    await page.request.put('/api/admin/limits', { data: limitsBefore });
    if (playgroundChat !== undefined) await deletePlaygroundChat(page.request, playgroundChat);
  }
});

test('takes a model out of use for new chats and puts it back', async ({ page, browser }) => {
  await signInAsAdmin(page);
  const visitorContext = await browser.newContext();
  const visitor = await visitorContext.newPage();
  await signInAsNewUser(visitor);
  /** Whether the visitor's new-chat screen offers each model of Claude Code. */
  const offered = async (): Promise<{ sonnet: number; haiku: number }> => {
    await visitor.goto('/');
    await visitor.getByRole('combobox', { name: 'Model' }).click();
    await expect(visitor.getByRole('option', { name: /Claude Sonnet 5\.5/ })).toBeVisible();
    const counts = { sonnet: await visitor.getByRole('option', { name: /Claude Sonnet 5\.5/ }).count(), haiku: await visitor.getByRole('option', { name: /Claude Haiku 5\.5/ }).count() };
    await visitor.keyboard.press('Escape');
    return counts;
  };
  try {
    expect(await offered()).toEqual({ sonnet: 1, haiku: 1 });

    await openAdminScreen(page, 'Agents & Models');
    const toggle = page.getByRole('switch', { name: 'Claude Haiku 5.5 with Claude Code' });
    await toggle.click();
    await expect(page.getByText('Claude Code \u00b7 Claude Haiku 5.5 is no longer offered.')).toBeVisible();
    await expect(toggle).not.toBeChecked();

    // A visitor is no longer offered it, and the profile that points at it says so.
    expect(await offered()).toEqual({ sonnet: 1, haiku: 0 });
    const fast = visitor.getByRole('group', { name: /^Profiles/ }).getByRole('button', { name: /^Fast/ });
    await expect(fast).toBeDisabled();
    await expect(fast).toContainText('Unavailable: Not offered right now');
    // The API refuses it too: hiding it is not what keeps it out of use.
    const refused = await visitor.request.post('/api/chats', { data: { title: 'x', agentId: 'claude-code', modelId: 'claude-haiku-5-5' } });
    expect(refused.status()).toBe(422);

    await toggle.click();
    await expect(page.getByText('Claude Code \u00b7 Claude Haiku 5.5 is offered again.')).toBeVisible();
    expect(await offered()).toEqual({ sonnet: 1, haiku: 1 });
  } finally {
    await page.request.put('/api/admin/access', { data: { agentId: 'claude-code', modelId: 'claude-haiku-5-5', enabled: true } });
    await visitorContext.close();
  }
});

test('saves a prompt version, makes it active and goes back to no added instructions', async ({ page }) => {
  await signInAsAdmin(page);
  try {
    await openAdminScreen(page, 'Agents & Models');
    await page.getByRole('tab', { name: 'Prompts' }).click();
    await expect(page.getByText('No added instructions are in use.')).toBeVisible();

    // An empty version is refused next to the field.
    await page.getByRole('button', { name: 'Save version' }).click();
    await expect(page.getByText('Write the instructions first.')).toBeVisible();
    await expect(page.getByLabel('Instructions')).toHaveAttribute('aria-invalid', 'true');

    await page.getByLabel('Instructions').fill('Answer in one short line.');
    await page.getByLabel('Note (optional)').fill('Browser test');
    await page.getByRole('button', { name: 'Save version' }).click();
    const saved = page.getByText(/^Version \d+ was saved\. It is not active yet\.$/);
    await expect(saved).toBeVisible();
    const version = /Version (\d+)/.exec(await saved.innerText())?.[1] ?? '';
    // Saved, listed with its text, and not in use yet.
    const versions = page.getByRole('list', { name: 'Prompt versions, newest first' });
    await expect(versions.getByRole('listitem').first()).toContainText(`Version ${version}`);
    await expect(versions.getByRole('listitem').first()).toContainText('Answer in one short line.');
    await expect(versions.getByRole('listitem').first()).toContainText('Browser test');
    await expect(page.getByText('No added instructions are in use.')).toBeVisible();

    await page.getByRole('button', { name: `Make active: version ${version}` }).click();
    await expect(page.getByText(`Version ${version} is active.`)).toBeVisible();
    await expect(versions.getByRole('listitem').first()).toContainText('Active');
    await shot(page, '17-admin-prompt-versions');
    await expectNoAccessibilityViolations(page);
    // The playground offers it by number, and says which one "active" means now.
    await openAdminScreen(page, 'Playground');
    await expect(page.getByRole('combobox', { name: 'Prompt version' })).toContainText(`Active version (now: version ${version})`);

    await openAdminScreen(page, 'Agents & Models');
    await page.getByRole('tab', { name: 'Prompts' }).click();
    await page.getByRole('button', { name: 'Use no added instructions' }).click();
    await expect(page.getByText('No added instructions are in use.')).toBeVisible();
    await expect(page.getByRole('button', { name: `Make active: version ${version}` })).toBeVisible();

    await openAdminScreen(page, 'Limits & Security');
    const audit = page.getByRole('group', { name: 'Audit log' });
    for (const action of ['prompt_version_created', 'prompt_activated', 'prompt_deactivated']) {
      await expect(audit.getByRole('row', { name: new RegExp(action) }).first()).toBeVisible();
    }
  } finally {
    await page.request.put('/api/admin/prompts/active', { data: { version: null } });
  }
});

test('stops running turns in an emergency, keeps new turns paused until resumed, and stops one turn', async ({ page, browser }) => {
  test.setTimeout(360_000);
  // `page` is an ordinary user with a running turn; the administrator is another browser.
  await signInAsNewUser(page);
  await startChat(page, `${SLOW} Take your time.`);
  await expect(conversation(page).getByText(REPLY).first()).toBeVisible();

  const adminContext = await browser.newContext();
  const admin = await adminContext.newPage();
  try {
    await signInAsAdmin(admin);
    const active = admin.getByRole('group', { name: 'Active turns' });
    await expect(active.getByRole('row').nth(1)).toContainText('Running');
    await shot(admin, '23-admin-active-turn');

    await openAdminScreen(admin, 'Limits & Security');
    await admin.getByRole('button', { name: 'Emergency stop' }).click();
    const dialog = admin.getByRole('alertdialog', { name: 'Stop every running turn?' });
    // The effect is stated before anything happens.
    await expect(dialog).toContainText('on every account, is stopped now');
    await expect(dialog).toContainText('stay paused until an administrator resumes them');
    await shot(admin, '24-admin-emergency-stop-confirm');
    await expectNoAccessibilityViolations(admin);
    // Cancelling changes nothing.
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(admin.getByText('New turns are allowed')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Stop the turn' })).toBeVisible();

    await admin.getByRole('button', { name: 'Emergency stop' }).click();
    await dialog.getByRole('button', { name: 'Stop all turns' }).click();
    await expect(admin.getByText('Emergency stop done: 1 running turn was stopped. New turns stay paused until you resume them.')).toBeVisible();
    await expect(admin.getByText('New turns are paused', { exact: true })).toBeVisible();

    // The user sees the turn end without doing anything, with what it had written kept.
    await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
    await expect(usageLine(page)).toContainText('Stopped');
    const kept = (await conversation(page).locator('.is-assistant').last().innerText()).split(REPLY).length - 1;
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(40);

    // A new turn is refused with a reason, and the message goes back into the composer.
    await composer(page).fill('Are you there?');
    await page.getByRole('button', { name: 'Send message' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'An administrator has paused new turns' })).toBeVisible();
    await expect(composer(page)).toHaveValue('Are you there?');
    await shot(page, '25-user-sees-paused');

    await openAdminScreen(admin, 'Overview');
    await expect(admin.getByText('New turns are paused.', { exact: true })).toBeVisible();
    await openAdminScreen(admin, 'Limits & Security');
    await admin.getByRole('button', { name: 'Resume new turns' }).click();
    await expect(admin.getByText('New turns are allowed')).toBeVisible();
    const audit = admin.getByRole('group', { name: 'Audit log' });
    await expect(audit.getByRole('row', { name: /emergency_stop/ }).first()).toContainText('"paused":true,"stopped":1');

    // After resuming, the user can run a turn again; the administrator stops just that one.
    await composer(page).fill(`${SLOW} Once more.`);
    await page.getByRole('button', { name: 'Send message' }).click();
    await expect(page.getByRole('button', { name: 'Stop the turn' })).toBeVisible();
    // Wait for the new answer itself: a turn stopped before it wrote anything leaves no answer.
    await expect(conversation(page).locator('.is-assistant')).toHaveCount(2);
    await expect(conversation(page).locator('.is-assistant').last().getByText(REPLY).first()).toBeVisible();
    await openAdminScreen(admin, 'Overview');
    await active.getByRole('button', { name: /^Stop the turn started / }).click();
    await admin.getByRole('alertdialog', { name: 'Stop this turn?' }).getByRole('button', { name: 'Stop turn' }).click();
    await expect(admin.getByText('The turn was stopped.', { exact: false })).toBeVisible();
    await expect(active).toContainText('No turn is running.');
    await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
    await expect(usageLine(page)).toHaveCount(2);
    await expect(usageLine(page).last()).toContainText('Stopped');
  } finally {
    await admin.request.put('/api/admin/pause', { data: { paused: false } });
    await adminContext.close();
  }
});
