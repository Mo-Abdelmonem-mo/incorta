import { expect, test } from '@playwright/test';
import {
  ASK,
  BUILD,
  composer,
  conversation,
  deleteAllChats,
  deleteFirstChat,
  expectNoAccessibilityViolations,
  FAIL,
  ONE_PIXEL_PNG,
  REPLY,
  shot,
  sidebarChats,
  signInAsNewUser,
  SLOW,
  startChat,
  usageLine,
} from './support';

test.describe.configure({ mode: 'serial' });

/** A preview's address: `<capability>.preview.localhost` on the gateway's port, with nothing in the path. */
const PREVIEW_ORIGIN = /^http:\/\/[0-9a-f]{40}\.preview\.localhost:\d+\//;

// Every test is a new user with nothing in their workspace.
test.beforeEach(async ({ page }) => {
  await signInAsNewUser(page);
});

// Deleting the user's chats removes their sandboxes, so nothing is left running.
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await deleteAllChats(page);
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
  // It has an origin of its own (a development server's modules and hot reload need one), on another site than the app.
  expect(await frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin allow-forms allow-popups');
  // It is loaded through the preview gateway, under a host name only this user's session was given.
  const previewSrc = (await frame.getAttribute('src')) ?? '';
  expect(previewSrc).toMatch(PREVIEW_ORIGIN);
  // The sandbox's own published port is nowhere in the page: not in the frame, a link or the text.
  expect(await page.content()).not.toContain('127.0.0.1:4');
  expect(await page.getByRole('link', { name: 'Open preview in a new tab' }).getAttribute('href')).toBe(previewSrc);
  const previewFrame = page.frames().find((candidate) => PREVIEW_ORIGIN.test(candidate.url()));
  // With an origin of its own it still cannot touch the app around it, plant a cookie on the app's
  // host, or leave a service worker behind.
  const reach = await previewFrame?.evaluate(async () => {
    let parent = 'readable';
    try {
      window.parent.document.querySelector('body');
    } catch {
      parent = 'refused';
    }
    document.cookie = 'probe=1; Domain=localhost; Path=/';
    const worker = await navigator.serviceWorker.register('/sw.js').then(() => 'registered', () => 'refused');
    return { parent, worker };
  });
  expect(reach).toEqual({ parent: 'refused', worker: 'refused' });
  expect((await page.context().cookies()).map((cookie) => cookie.name)).not.toContain('probe');
  // The agent's page asks the app's API for the user's chats, with credentials.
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
  const toPreview = requests.filter((request) => PREVIEW_ORIGIN.test(request.url));
  expect(toPreview.length).toBeGreaterThan(0);
  // The browser itself never went to a sandbox port.
  expect(requests.filter((request) => /^https?:\/\/127\.0\.0\.1:4\d{4}\//.test(request.url))).toEqual([]);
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

test('does not call a running turn ended while its stream is still being joined', async ({ page }) => {
  await startChat(page, `${SLOW} Take your time.`);
  await expect(conversation(page).getByText(REPLY).first()).toBeVisible();

  // The stream is held back, so the page has only what is stored: the message, and a turn without an end.
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/chats/*/stream', async (route) => {
    await held;
    await route.continue();
  });
  const asked = page.waitForRequest('**/api/chats/*/stream');
  await page.reload();
  await asked;
  await expect(conversation(page).getByText(`${SLOW} Take your time.`)).toBeVisible();
  await expect(conversation(page)).not.toContainText('This turn ended before the agent wrote an answer.');

  release();
  await expect(conversation(page).getByText(REPLY).first()).toBeVisible();
  await page.getByRole('button', { name: 'Stop the turn' }).click();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
});

test('shows an agent question inline and continues with the answer', async ({ page }) => {
  await startChat(page, `${ASK} Pick a colour.`);
  const question = page.getByRole('form', { name: 'Agent question' });
  await expect(question).toContainText('Which colour should the button be?');
  // A question came out of the sandbox, so it is not said to be starting any more.
  await expect(page.getByRole('status').filter({ hasText: 'Sandbox ready' })).toBeVisible();
  await expect(page.getByRole('complementary', { name: 'Workspace' })).not.toContainText('Sandbox is starting');
  await shot(page, '06-agent-question');
  await expectNoAccessibilityViolations(page);

  // The question survives a refresh while the turn waits.
  await page.reload();
  await expect(question).toContainText('Which colour should the button be?');
  await question.getByLabel('Blue').check();
  await question.getByRole('button', { name: 'Answer', exact: true }).click();
  await expect(conversation(page).getByText('Thanks, noted.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
  const answered = page.getByRole('region', { name: 'Agent question' });
  await expect(answered).toContainText('You answered: Blue');
  await shot(page, '07-question-answered');
  await page.reload();
  await expect(answered).toContainText('You answered: Blue');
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

test('renames and deletes chats, and keeps them from another user', async ({ page, browser }) => {
  const chatId = await startChat(page, 'Say hello.');
  await expect(conversation(page).getByText(REPLY)).toBeVisible();

  const other = await browser.newContext();
  const stranger = await other.newPage();
  // Without a session the address shows only the sign-in page; with another account, nothing of the chat.
  await stranger.goto(`/c/${chatId}`);
  await expect(stranger.getByRole('heading', { level: 1, name: 'Sign in' })).toBeVisible();
  await signInAsNewUser(stranger);
  await stranger.goto(`/c/${chatId}`);
  await expect(stranger.getByText('Chat not found')).toBeVisible();
  await expect(sidebarChats(stranger)).toHaveCount(0);
  await other.close();

  await page.getByRole('button', { name: 'Actions for Say hello.' }).first().click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await page.getByRole('textbox', { name: 'Name' }).fill('Greeting');
  await page.keyboard.press('Escape');
  // The dialog has no button of its own on the page: focus goes back to the menu that opened it.
  await expect(page.getByRole('button', { name: 'Actions for Say hello.' })).toBeFocused();
  await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await page.getByRole('textbox', { name: 'Name' }).fill('Greeting');
  await page.getByRole('button', { name: 'Rename' }).click();
  await expect(page.getByRole('navigation', { name: 'Chats' }).getByRole('link', { name: /Greeting/ })).toBeVisible();
  await shot(page, '09-sidebar');

  await deleteFirstChat(page);
  await expect(sidebarChats(page)).toHaveCount(0);
});

test('hands a message back when the network fails before the server has it', async ({ page }) => {
  await startChat(page, 'Say hello.');
  await expect(conversation(page).getByText(REPLY)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
  await page.route('**/api/chats/*/turns', (route) => (route.request().method() === 'POST' ? route.abort('internetdisconnected') : route.fallback()));
  await composer(page).fill('Do not lose this.');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('alert')).toContainText('The server could not be reached.');
  await expect(composer(page)).toHaveValue('Do not lose this.');
  await expect(conversation(page).getByText('Do not lose this.')).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('shows an attached image with the message and in the workspace', async ({ page }) => {
  await page.goto('/');
  await composer(page).fill('Look at this picture.');
  await page.locator('input[type=file][multiple]').setInputFiles({ name: 'pixel.png', mimeType: 'image/png', buffer: ONE_PIXEL_PNG });
  await expect(page.getByRole('list', { name: 'Attached files' })).toContainText('pixel.png');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(conversation(page).getByText(REPLY)).toBeVisible();

  // The image is shown with the user's message, loaded from this chat's own attachment route.
  const image = conversation(page).locator('.is-user').getByRole('img', { name: 'pixel.png' });
  await expect(image).toBeVisible();
  expect(await image.getAttribute('src')).toMatch(/^\/api\/chats\/[0-9a-f-]{36}\/attachments\/[0-9a-f-]{36}$/);
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1);

  // And it is a file in the workspace, shown as an image because its bytes are a PNG.
  await page.getByRole('tab', { name: 'Files' }).click();
  await page.getByRole('button', { name: '.attachments' }).click();
  await page.getByRole('button', { name: /pixel\.png$/ }).click();
  const viewer = page.getByRole('region', { name: /File \.attachments\// });
  await expect(viewer.getByRole('img')).toBeVisible();
  await expect.poll(() => viewer.getByRole('img').evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1);
  await shot(page, '18-image-attachment');

  await page.reload();
  await expect(conversation(page).locator('.is-user').getByRole('img', { name: 'pixel.png' })).toBeVisible();
});

test('shows the sandbox starting while the first turn creates it, then ready', async ({ page }) => {
  await startChat(page, 'Say hello.');
  // The first turn of a chat creates its sandbox, which takes several seconds.
  await expect(page.getByRole('status').filter({ hasText: 'Sandbox starting' })).toBeVisible();
  await shot(page, '19-sandbox-starting');
  await expect(conversation(page).getByText(REPLY)).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Sandbox ready' })).toBeVisible();
});

test('shows a sandbox error and an expired sandbox (stubbed status responses)', async ({ page }) => {
  const chatId = await startChat(page, 'Say hello.');
  await expect(conversation(page).getByText(REPLY)).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Sandbox ready' })).toBeVisible();

  // Stubbed: the status route answers "error" instead of the real state. This checks what the
  // page shows for that answer; it does not break a real sandbox.
  await page.route(`**/api/chats/${chatId}/sandbox`, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'error', previewLive: false }) }),
  );
  await expect(page.getByRole('status').filter({ hasText: 'Sandbox error' })).toBeVisible();
  await expect(page.getByRole('complementary', { name: 'Workspace' })).toContainText('The sandbox is not available');
  await shot(page, '20-sandbox-error-stubbed');
  await expectNoAccessibilityViolations(page);

  // Stubbed: the status route answers "none" for a chat that has messages, which is how an
  // expired sandbox looks to the page.
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.route(`**/api/chats/${chatId}/sandbox`, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'none', previewLive: false }) }),
  );
  await expect(page.getByRole('status').filter({ hasText: 'Sandbox expired' })).toBeVisible();
  await expect(page.getByRole('complementary', { name: 'Workspace' })).toContainText('The sandbox has expired');

  // Stubbed: the status route fails altogether. The last known state is kept while it does, so
  // the page is loaded again to see what it shows when it has never had an answer.
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.route(`**/api/chats/${chatId}/sandbox`, (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{}' }));
  await page.reload();
  await expect(page.getByRole('status').filter({ hasText: 'Sandbox status unavailable' })).toBeVisible();
});

test('a preview address stops answering once its chat is deleted', async ({ page, context }) => {
  await startChat(page, `${BUILD} Build me a page.`);
  const frame = page.locator('iframe[title="Application preview"]');
  await expect(page.frameLocator('iframe[title="Application preview"]').getByRole('heading', { name: 'Built by the scripted provider' })).toBeVisible();
  const address = (await frame.getAttribute('src')) ?? '';
  expect(address).toMatch(PREVIEW_ORIGIN);

  // Opened on its own it is the same page: the host name is what authorizes, for as long as the session and chat last.
  const tab = await context.newPage();
  expect((await tab.goto(address))?.status()).toBe(200);
  await expect(tab.getByRole('heading', { name: 'Built by the scripted provider' })).toBeVisible();

  // In its own tab the page has a real origin, on another site than the app: a request it
  // makes to the app's API carries no session cookie and its answer cannot be read.
  const appOrigin = new URL(page.url()).origin;
  const carried: Array<Promise<string | undefined>> = [];
  tab.on('request', (request) => {
    if (request.url() === `${appOrigin}/api/chats`) carried.push(request.allHeaders().then((headers) => headers['cookie'], () => undefined));
  });
  const stolen = await tab.evaluate(
    (url) => fetch(url, { credentials: 'include' }).then(async (response) => `answered ${String(response.status)} ${await response.text()}`, () => 'refused'),
    `${appOrigin}/api/chats`,
  );
  expect(stolen).toBe('refused');
  expect(carried.length).toBeGreaterThan(0);
  expect(await Promise.all(carried)).toEqual(carried.map(() => undefined));
  // And the preview's host was given no cookie of the app.
  expect((await context.cookies(address)).map((cookie) => cookie.name)).toEqual([]);

  await deleteAllChats(page);
  const gone = await tab.goto(address);
  expect(gone?.status()).toBe(404);
  await expect(tab.getByRole('heading', { name: 'Built by the scripted provider' })).toHaveCount(0);
  await tab.close();
});

test('shows a failed turn as an error in the conversation', async ({ page }) => {
  await startChat(page, `${FAIL} This request is refused by the scripted provider.`);
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible({ timeout: 150_000 });
  await expect(page.getByRole('alert').filter({ hasText: 'The agent could not complete this turn.' })).toBeVisible();
  await expect(page.getByText('Failed', { exact: true }).first()).toBeVisible();
  // The agent wrote nothing, so the conversation says how the turn ended instead of an answer.
  await expect(conversation(page)).toContainText('This turn ended before the agent wrote an answer.');
  await expect(usageLine(page)).toContainText('Failed');
  await shot(page, '21-failed-turn');

  // The failure is stored with the turn: it is still marked after a reload.
  await page.reload();
  await expect(conversation(page).getByText(`${FAIL} This request is refused by the scripted provider.`)).toBeVisible();
  await expect(usageLine(page)).toContainText('Failed');
});

test('runs a turn with OpenCode (scripted Anthropic stand-in) and shows what it took', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('combobox', { name: 'Agent' }).click();
  await page.getByRole('option', { name: 'OpenCode' }).click();
  await expect(page.getByRole('combobox', { name: 'Model' })).toContainText('Claude Sonnet 5.5');
  await composer(page).fill('Say hello.');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(conversation(page).getByText(REPLY)).toBeVisible();
  await expect(page.getByText('OpenCode \u00b7 Claude Sonnet 5.5').first()).toBeVisible();

  // The usage line under the finished answer: measured time, reported tokens, an estimate.
  const usage = usageLine(page);
  await expect(usage).toContainText(/Worked for \d/);
  const button = usage.getByRole('button', { name: /^Usage for this reply:\s*\S+ tokens \u00b7 est\. / });
  await expect(button).toHaveAccessibleDescription(/Tokens as reported: input \d.*It is not a bill\.$/);
  // Its breakdown opens under the pointer, on keyboard focus and on a click, and closes with Escape.
  const card = page.getByRole('dialog', { name: 'Usage for this reply' });
  await button.hover();
  await expect(card.getByRole('columnheader')).toHaveText(['Model', 'In', 'Cache R/W', 'Out', '$']);
  await expect(card.getByRole('row', { name: /^Claude Sonnet 5\.5 / })).toBeVisible();
  await expect(card).toContainText('It is not a bill.');
  await composer(page).hover();
  await expect(card).toHaveCount(0);
  await button.focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(button).toBeFocused();
  await expect(card).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await expect(button).toBeFocused();
  // Opened by a click it stays when the pointer leaves.
  await button.click();
  await composer(page).hover();
  await expect(card).toBeVisible();
  await shot(page, '22-opencode-turn-with-usage');
  await expectNoAccessibilityViolations(page);
});

test('offers profile shortcuts that set the agent and model, and says why one is unavailable', async ({ page }) => {
  await page.goto('/');
  const profiles = page.getByRole('group', { name: /^Profiles/ });
  await expect(profiles.getByRole('button', { name: /^Fast/ })).toBeEnabled();
  // No OpenAI key on the test server, so the two OpenAI profiles cannot be used.
  await expect(profiles.getByRole('button', { name: /^Quality/ })).toBeDisabled();
  await expect(profiles.getByRole('button', { name: /^Quality/ })).toContainText('Unavailable: OpenAI is not configured');

  await profiles.getByRole('button', { name: /^Fast/ }).click();
  await expect(page.getByRole('combobox', { name: 'Model' })).toContainText('Claude Haiku 5.5');
  await expect(profiles.getByRole('button', { name: /^Fast/ })).toHaveAttribute('aria-pressed', 'true');
  await profiles.getByRole('button', { name: /^Balanced/ }).click();
  await expect(page.getByRole('combobox', { name: 'Model' })).toContainText('Claude Sonnet 5.5');
  await expectNoAccessibilityViolations(page);
});
