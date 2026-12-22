import { expect, type Frame, type Page, test } from '@playwright/test';

const APP = 'https://app.example.test';
const SESSION = '__Host-incorta_session';

/** A call the application's own page makes. */
const own = (page: Page, method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> =>
  page.evaluate(
    async ([verb, url, json]) => {
      const response = await fetch(url, { method: verb, ...(json === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: json }) });
      const text = await response.text();
      return { status: response.status, body: text === '' ? null : (JSON.parse(text) as unknown) };
    },
    [method, `/api${path}`, body === undefined ? undefined : JSON.stringify(body)] as const,
  );

/** Signed in on the application's page, with a preview of the user's own chat open in a frame, as in the product. */
async function withPreview(page: Page): Promise<{ frame: Frame; chatId: string; token: string }> {
  await page.goto('/');
  expect((await own(page, 'POST', '/session/sign-in', { email: 'admin@example.test', password: 'a synthetic test password' })).status).toBe(200);
  const chatId = ((await own(page, 'POST', '/chats', { agentId: 'claude-code', modelId: 'claude-haiku-5-5' })).body as { id: string }).id;
  await expect(async () => {
    expect((await own(page, 'POST', `/chats/${chatId}/preview-session`)).status).toBe(200);
  }).toPass();
  const { url } = (await own(page, 'POST', `/chats/${chatId}/preview-session`)).body as { url: string };
  await page.evaluate((address) => {
    const element = document.createElement('iframe');
    element.src = address;
    document.body.append(element);
  }, url);
  await expect(page.frameLocator('iframe').getByRole('heading')).toHaveText('A page an agent wrote');
  const frame = page.frames().find((one) => one.url() === url);
  if (frame === undefined) throw new Error('The preview did not open.');
  const cookie = (await page.context().cookies(APP)).find(({ name }) => name === SESSION);
  return { frame, chatId, token: cookie?.value ?? '' };
}

test('the session is a cookie of the application host alone, and a hostile preview neither replaces nor clears it', async ({ page }) => {
  const { frame, token } = await withPreview(page);
  const [cookie] = (await page.context().cookies(APP)).filter(({ name }) => name === SESSION);
  expect(cookie).toMatchObject({ domain: 'app.example.test', path: '/', secure: true, httpOnly: true, sameSite: 'Strict' });
  expect(token).toMatch(/^[\w-]{43}$/);

  // Everything a page can try: the name itself, the name without its prefix, other case, no name, and white space a server might trim.
  await frame.evaluate(() => {
    const everywhere = 'Domain=example.test; Path=/; Secure';
    for (const name of ['__Host-incorta_session', '__host-incorta_session', 'incorta_session', '', '\u2003__Host-incorta_session', '\u00a0__Host-incorta_session']) {
      document.cookie = `${name}=planted; ${everywhere}`;
      document.cookie = `${name}=planted; Domain=example.test; Path=/api; Secure`;
    }
    document.cookie = '=__Host-incorta_session=planted; Domain=example.test; Path=/; Secure';
  });
  const sent = page.waitForRequest((request) => request.url() === `${APP}/api/chats`);
  expect(await own(page, 'GET', '/chats')).toMatchObject({ status: 200, body: [expect.anything()] });
  const header = (await (await sent).allHeaders())['cookie'] ?? '';
  // The planting did work for names that are not protected: this is the attack, not a page that could do nothing.
  expect(header).toContain('; incorta_session=planted');
  expect(header.split('; ').filter((pair) => pair.startsWith(`${SESSION}=`))).toEqual([`${SESSION}=${token}`]);
  expect((await own(page, 'POST', '/session')).body).toMatchObject({ role: 'admin' });
});

test('a preview cannot read from the application or change anything in it, although the browser sends the session along', async ({ page }) => {
  const { frame, chatId } = await withPreview(page);
  const before = (await own(page, 'GET', '/chats')).body as unknown[];
  /** What the API was asked and answered since the last look. */
  const answers = (): Promise<unknown> => page.evaluate(() => fetch('/answers').then((response) => response.json() as Promise<unknown>));
  const attempt = async (path: string, init: RequestInit): Promise<{ page: string; api: unknown }> => {
    await answers();
    const seen = await frame.evaluate(
      ([url, options]) => fetch(url, options as RequestInit).then(async (response) => `${response.type} "${await response.text()}"`, () => 'blocked'),
      [`${APP}/api${path}`, init] as const,
    );
    return { page: seen, api: await answers() };
  };
  const refused = (call: string): unknown => ({ call, site: 'same-site', session: true, status: 403 });

  // Reading: refused by the server although the session came along, and the page sees nothing.
  for (const path of ['/chats', `/chats/${chatId}`, '/admin/overview']) {
    for (const mode of ['no-cors', 'cors'] as const) {
      expect(await attempt(path, { mode, credentials: 'include' })).toEqual({ page: 'blocked', api: [refused(`GET /api${path}`)] });
    }
  }
  // Changing: what a page may send without being asked first. Signing the viewer out, or in as somebody else, too.
  const body = JSON.stringify({ agentId: 'claude-code', modelId: 'claude-haiku-5-5' });
  for (const path of ['/chats', '/session/sign-out', '/session/sign-in', `/chats/${chatId}/preview-session`]) {
    for (const type of ['text/plain', 'application/x-www-form-urlencoded']) {
      expect(await attempt(path, { method: 'POST', mode: 'no-cors', credentials: 'include', headers: { 'content-type': type }, body })).toEqual({ page: 'blocked', api: [refused(`POST /api${path}`)] });
    }
  }
  // What needs asking first never gets past the asking.
  for (const init of [{ method: 'DELETE' }, { method: 'POST', headers: { 'content-type': 'application/json' }, body }]) {
    const { page: seen, api } = await attempt(`/chats/${chatId}`, { ...init, credentials: 'include' });
    expect([seen, (api as Array<{ call: string }>).map(({ call }) => call.split(' ')[0])]).toEqual(['blocked', ['OPTIONS']]);
  }
  // An HTML form, sent from the preview into a frame of its own.
  await frame.evaluate((action) => {
    const inner = Object.assign(document.createElement('iframe'), { name: 'target' });
    const form = Object.assign(document.createElement('form'), { action, method: 'post', target: 'target', enctype: 'text/plain' });
    document.body.append(inner, form);
    form.submit();
  }, `${APP}/api/chats`);
  await expect.poll(answers).toEqual([refused('POST /api/chats')]);

  // The same calls from the application's own page still work, and nothing was created, deleted or ended.
  expect((await own(page, 'GET', '/chats')).body).toHaveLength(before.length);
});

test('a preview cannot frame the application, join its origin or outlive the session', async ({ page }) => {
  const { frame } = await withPreview(page);
  const address = frame.url();
  // Until then its address does open, so what ends it below is the sign-out.
  expect((await (await page.context().newPage()).goto(address))?.status()).toBe(200);
  await frame.evaluate((url) => {
    document.body.append(Object.assign(document.createElement('iframe'), { src: url, name: 'application' }));
  }, `${APP}/`);
  await expect.poll(() => page.frames().find((one) => one.name() === 'application')?.url()).toMatch(/^chrome-error:/);

  expect(
    await frame.evaluate(() => {
      const outcome = { cluster: (window as { originAgentCluster?: boolean }).originAgentCluster, parent: '' };
      try {
        Reflect.set(document, 'domain', 'example.test');
      } catch {
        // Refused outright, or ignored: either way the parent must stay out of reach.
      }
      try {
        outcome.parent = `reached: ${window.parent.document.title}`;
      } catch {
        outcome.parent = 'out of reach';
      }
      return outcome;
    }),
  ).toEqual({ cluster: true, parent: 'out of reach' });

  expect((await own(page, 'POST', '/session/sign-out')).status).toBe(204);
  const later = await page.context().newPage();
  await expect(async () => {
    expect((await later.goto(address))?.status()).toBe(404);
  }).toPass({ timeout: 10_000 });
});
