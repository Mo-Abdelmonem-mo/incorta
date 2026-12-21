import { createHash, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Sessions } from '../src/auth/principal.js';
import { clientAddress } from '../src/common/client-address.js';
import type { AppConfig } from '../src/config/app-config.js';
import { HealthService } from '../src/health/health.service.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, until } from './support/backend.js';
import { ScriptedRunner } from './support/scripted-runner.js';

const ADMIN_EMAIL = 'admin@example.test';
const ADMIN_PASSWORD = 'a synthetic test password';
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);

let api: TestApi;
let runner: ScriptedRunner;

async function start(overrides: Partial<NodeJS.ProcessEnv> = {}): Promise<AppConfig> {
  const config = testConfig(overrides);
  await resetTestData(config);
  runner = new ScriptedRunner();
  api = await startApi(config, runner);
  return config;
}

afterEach(async () => {
  runner.release();
  await api.close();
});

const outcome = async (response: Response): Promise<string> => {
  const body = (await response.json().catch(() => ({}))) as { code?: string };
  return response.ok ? String(response.status) : `${response.status} ${body.code ?? ''}`;
};

describe('sign-in limits', () => {
  /** A sign-in as a reverse proxy would pass it on: the client's address is the last entry it wrote. */
  const signIn = async (forwardedFor: string, email: string, password: string): Promise<number> => {
    const response = await fetch(`${api.url}/api/session/sign-in`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': forwardedFor },
      body: JSON.stringify({ email, password }),
    });
    await response.arrayBuffer();
    return response.status;
  };
  const failures = async (): Promise<number> => (await api.database.query(`select 1 from audit_log where action = 'sign_in_failed'`)).rowCount ?? 0;

  it('counts each client behind a trusted proxy on its own, so a stranger cannot lock an account out', async () => {
    await start({ RATE_LIMIT_SIGN_INS_PER_QUARTER_HOUR: '3', TRUSTED_PROXY_HOPS: '1' });
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const attacker = '203.0.113.9';
    const owner = '198.51.100.7';

    // Someone who only knows the address uses up their attempts on it. Past the limit the password is not looked at.
    const guesses: number[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) guesses.push(await signIn(attacker, ADMIN_EMAIL, 'a wrong password'));
    expect(guesses).toEqual([401, 401, 401, 429, 429]);
    expect(await failures()).toBe(3);
    // Entries a client wrote itself come before the proxy's and are not believed: still the same client.
    expect(await signIn(`192.0.2.200, ${attacker}`, ADMIN_EMAIL, ADMIN_PASSWORD)).toBe(429);

    // The owner, somewhere else, is not affected, however often they sign in.
    for (let attempt = 0; attempt < 8; attempt += 1) expect(await signIn(owner, ADMIN_EMAIL, ADMIN_PASSWORD)).toBe(200);
    // Their own mistakes count, are forgotten when they get it right, and do not carry over.
    expect([await signIn(owner, ADMIN_EMAIL, 'a typo'), await signIn(owner, ADMIN_EMAIL, 'a typo')]).toEqual([401, 401]);
    expect(await signIn(owner, ADMIN_EMAIL, ADMIN_PASSWORD)).toBe(200);
    expect([await signIn(owner, ADMIN_EMAIL, 'a typo'), await signIn(owner, ADMIN_EMAIL, 'a typo'), await signIn(owner, ADMIN_EMAIL, ADMIN_PASSWORD)]).toEqual([401, 401, 200]);
  });

  it('counts what one address gets wrong over all accounts, and does not let a sign-in that works wipe it', async () => {
    await start({ RATE_LIMIT_SIGN_INS_PER_QUARTER_HOUR: '3', TRUSTED_PROXY_HOPS: '1' });
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const sprayer = '203.0.113.50';

    const statuses: number[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) statuses.push(await signIn(sprayer, `someone-${attempt}@example.test`, 'a wrong password'));
    // Signing in to an account of its own gives the address nothing back.
    expect(await signIn(sprayer, ADMIN_EMAIL, ADMIN_PASSWORD)).toBe(200);
    for (let attempt = 5; attempt < 8; attempt += 1) statuses.push(await signIn(sprayer, `someone-${attempt}@example.test`, 'a wrong password'));
    // Twice the per-account limit, then nothing more from there, whatever account is named.
    expect(statuses).toEqual([401, 401, 401, 401, 401, 401, 429, 429]);
    expect(await signIn('198.51.100.7', 'someone-0@example.test', 'a wrong password')).toBe(401);
  });

  it('bounds a guess at one account that is spread over many addresses', async () => {
    await start({ RATE_LIMIT_SIGN_INS_PER_QUARTER_HOUR: '1', TRUSTED_PROXY_HOPS: '1' });
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);

    // Ten times the per-address limit, each attempt from another address.
    for (let address = 1; address <= 10; address += 1) expect(await signIn(`203.0.113.${address}`, ADMIN_EMAIL, 'a wrong password')).toBe(401);
    expect(await signIn('203.0.113.11', ADMIN_EMAIL, 'a wrong password')).toBe(429);
    expect(await failures()).toBe(10);
    // The price of that bound, for the rest of the quarter hour: the right password is refused as well.
    expect(await signIn('198.51.100.7', ADMIN_EMAIL, ADMIN_PASSWORD)).toBe(429);
  });

  it('ignores the forwarding header when no proxy is trusted', async () => {
    await start({ RATE_LIMIT_SIGN_INS_PER_QUARTER_HOUR: '3' });
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);

    // A client that names another address each time is still one client.
    const guesses: number[] = [];
    for (let attempt = 0; attempt < 4; attempt += 1) guesses.push(await signIn(`203.0.113.${attempt + 1}`, ADMIN_EMAIL, 'a wrong password'));
    expect(guesses).toEqual([401, 401, 401, 429]);
    expect(await signIn('198.51.100.7', ADMIN_EMAIL, ADMIN_PASSWORD)).toBe(429);
  });

  it('counts an IPv6 client by its network, and an IPv4 one by its address however it is written', () => {
    const counted = (ip: string | undefined): string => clientAddress({ ip });
    expect(counted('203.0.113.9')).toBe('203.0.113.9');
    expect(counted('::ffff:203.0.113.9')).toBe('203.0.113.9');
    // Every address of one /64 is one client; the next network is another.
    expect(counted('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(counted('2001:0DB8:0001:0002:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64');
    expect(counted('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64');
    expect(counted('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(counted('::1')).toBe('0:0:0:0::/64');
    expect(counted('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(counted(undefined)).toBe('');
  });

  it('removes sessions that have run out when someone signs in, and no others', async () => {
    await start();
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const current = await TestUser.signIn(api.url);
    const owner = (await api.database.query<{ id: string }>(`select id from users where email = $1`, [ADMIN_EMAIL])).rows[0]?.id;
    for (let index = 0; index < 5; index += 1) {
      await api.database.query(`insert into auth_sessions (token_hash, user_id, created_at, expires_at) values ($1, $2, now() - interval '13 hours', now() - interval '1 hour')`, [
        createHash('sha256').update(randomBytes(32)).digest(),
        owner,
      ]);
    }
    const count = async (where: string): Promise<number> => (await api.database.query(`select 1 from auth_sessions where ${where}`)).rowCount ?? 0;
    expect(await count('expires_at <= now()')).toBe(5);

    // A sign-in that fails cleans nothing up; one that works does.
    expect(await TestUser.signInAs(api.url, ADMIN_EMAIL, 'a wrong password')).toBeUndefined();
    expect(await count('expires_at <= now()')).toBe(5);
    const admin = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
    expect(await count('expires_at <= now()')).toBe(0);
    // The session just issued and the one that was already valid are both still there.
    expect(await count('expires_at > now()')).toBe(2);
    expect((await admin?.request('GET', '/chats'))?.status).toBe(200);
    expect((await current.request('GET', '/chats')).status).toBe(200);
  });
});

describe('health', () => {
  it('answers many callers at once from a single check, and again from that answer for a while', async () => {
    await start();
    const health = api.app.get(HealthService);
    const direct = await health.measure();
    const measure = vi.spyOn(health, 'measure');
    try {
      const responses = await Promise.all(Array.from({ length: 50 }, () => fetch(`${api.url}/api/health`)));
      const bodies = await Promise.all(responses.map((response) => response.json()));
      expect(measure).toHaveBeenCalledTimes(1);

      // What a caller gets is what it got before: the state of the three parts, and 503 unless all are up.
      expect(direct.checks).toMatchObject({ postgres: 'up', redis: 'up' });
      expect(Object.keys(direct.checks).sort()).toEqual(['opensandbox', 'postgres', 'redis']);
      for (const body of bodies) expect(body).toEqual(direct);
      for (const response of responses) expect(response.status).toBe(direct.status === 'ok' ? 200 : 503);

      // A second burst inside the time an answer is kept asks nothing at all when every part is up.
      const before = measure.mock.calls.length;
      const again = await Promise.all(Array.from({ length: 50 }, () => fetch(`${api.url}/api/health`).then((response) => response.json())));
      for (const body of again) expect(body).toEqual(direct);
      expect(measure.mock.calls.length - before).toBeLessThanOrEqual(direct.status === 'ok' ? 0 : 1);
    } finally {
      measure.mockRestore();
    }
  });
});

describe('per-account limits', () => {
  it('limits how fast one account creates chats', async () => {
    await start({ RATE_LIMIT_CHATS_PER_MINUTE: '3' });
    const user = await TestUser.signIn(api.url);
    const other = await TestUser.signIn(api.url);
    const made: string[] = [];
    for (let index = 0; index < 5; index += 1) made.push(await outcome(await user.request('POST', '/chats', { agentId: 'claude-code', modelId: 'claude-sonnet-5-5' })));
    expect(made).toEqual(['201', '201', '201', '429 rate_limited', '429 rate_limited']);
    expect(await user.json<unknown[]>('GET', '/chats')).toHaveLength(3);
    // Each account has its own count.
    expect((await other.createChat()).id).toBeTruthy();
  });

  it('limits how many chats one account holds', async () => {
    await start({ MAX_CHATS_PER_USER: '2' });
    const user = await TestUser.signIn(api.url);
    const other = await TestUser.signIn(api.url);
    const first = await user.createChat();
    await user.createChat();
    const refused = await user.request('POST', '/chats', { agentId: 'claude-code', modelId: 'claude-sonnet-5-5' });
    expect([refused.status, await refused.json()]).toEqual([429, { code: 'too_many_chats', message: expect.any(String) as string }]);
    expect(await user.json<unknown[]>('GET', '/chats')).toHaveLength(2);
    expect((await other.createChat()).id).toBeTruthy();

    // Deleting one makes room again.
    expect((await user.request('DELETE', `/chats/${first.id}`)).status).toBe(204);
    expect((await user.createChat()).id).toBeTruthy();
  });

  it('limits the attachments one account keeps over all its chats, and clears its expired ones wherever they are', async () => {
    await start({ MAX_ATTACHMENT_STORAGE_MB_PER_USER: '1' });
    const user = await TestUser.signIn(api.url);
    const other = await TestUser.signIn(api.url);
    const [first, second] = [await user.createChat(), await user.createChat()];
    const upload = (who: TestUser, chatId: string, bytes: number): Promise<Response> =>
      who.request('POST', `/chats/${chatId}/attachments`, undefined, { 'content-type': 'application/octet-stream', 'x-file-name': 'data.bin' }, new Uint8Array(bytes).fill(7));
    const stored = async (): Promise<number> => (await api.database.query('select 1 from attachments')).rowCount ?? 0;

    const kept = await upload(user, first.id, 600 * 1024);
    expect(kept.status).toBe(201);
    const keptId = ((await kept.json()) as { id: string }).id;
    // The total is the account's, not the chat's: a second chat does not get a second megabyte.
    const refused = await upload(user, second.id, 600 * 1024);
    expect([refused.status, await refused.json()]).toEqual([429, { code: 'attachment_storage_full', message: expect.any(String) as string }]);
    expect(await stored()).toBe(1);
    // What still fits is taken, and another account has its own megabyte.
    expect((await upload(user, second.id, 300 * 1024)).status).toBe(201);
    expect((await upload(other, (await other.createChat()).id, 600 * 1024)).status).toBe(201);
    // Two at the same moment that only fit one at a time: exactly one is kept.
    const racing = await Promise.all([upload(user, first.id, 100 * 1024), upload(user, second.id, 100 * 1024)]);
    expect(racing.map((response) => response.status).sort()).toEqual([201, 429]);

    // An unsent file that ran out in one chat is removed by an upload to another, and its room is free again.
    await api.database.query(`update attachments set created_at = now() - interval '25 hours' where id = $1`, [keptId]);
    expect((await upload(user, second.id, 600 * 1024)).status).toBe(201);
    expect((await api.database.query('select 1 from attachments where id = $1', [keptId])).rowCount).toBe(0);
  });

  it('limits how many connections of one account follow turns, and frees each place however the connection ends', async () => {
    await start({ MAX_STREAM_READERS_PER_USER: '2' });
    const user = await TestUser.signIn(api.url);
    const other = await TestUser.signIn(api.url);
    const [chat, spare] = [await user.createChat(), await user.createChat()];
    const follow = (who: TestUser, chatId: string): Promise<Response> => who.request('GET', `/chats/${chatId}/stream`);

    const sending = await user.send(chat.id, 'hold');
    expect(sending.status).toBe(200);
    await until(() => runner.holding === 1);
    const second = await follow(user, chat.id);
    expect(second.status).toBe(200);

    // Two are open. A third is refused, and so is a new turn, before it is started.
    const third = await follow(user, chat.id);
    expect([third.status, await third.json()]).toEqual([429, { code: 'too_many_streams', message: expect.any(String) as string }]);
    expect(await outcome(await user.send(spare.id, 'hold'))).toBe('429 too_many_streams');
    expect((await api.database.query('select 1 from turns')).rowCount).toBe(1);
    // Another account is not counted with this one.
    const otherChat = await other.createChat();
    const otherSending = await other.send(otherChat.id, 'hold');
    expect(otherSending.status).toBe(200);
    await until(() => runner.holding === 2);

    // A client that goes away gives its place back.
    await second.body?.cancel();
    let rejoined: Response | undefined;
    await until(async () => {
      const response = await follow(user, chat.id);
      if (response.status === 200) rejoined = response;
      else await response.arrayBuffer();
      return rejoined !== undefined;
    });

    // So does a turn that ends: every reader of it is done, and the account can start again.
    runner.release();
    await Promise.all([readStream(sending), readStream(rejoined as Response), readStream(otherSending)]);
    const next = await user.send(spare.id, 'hello');
    expect(next.status).toBe(200);
    await readStream(next);
    const again = await user.send(chat.id, 'hello again');
    expect(again.status).toBe(200);
    await readStream(again);
  });
});

describe('requests a page of another origin could cause', () => {
  const FORM_TYPES = ['application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'text/plain'];

  it('refuses a body that is not JSON on every route but the attachment upload', async () => {
    await start();
    const user = await TestUser.signIn(api.url);
    const chat = await user.createChat();
    const form = new TextEncoder().encode('agentId=claude-code&modelId=claude-sonnet-5-5');

    for (const type of FORM_TYPES) {
      expect(await outcome(await user.request('POST', '/chats', undefined, { 'content-type': type }, form))).toBe('415 json_required');
      expect(await outcome(await user.request('POST', '/session/sign-out', undefined, { 'content-type': type }, form))).toBe('415 json_required');
      expect(await outcome(await user.request('POST', '/session', undefined, { 'content-type': type }, form))).toBe('415 json_required');
      expect(await outcome(await user.request('PATCH', `/chats/${chat.id}`, undefined, { 'content-type': type }, form))).toBe('415 json_required');
      expect(await outcome(await user.request('DELETE', `/chats/${chat.id}`, undefined, { 'content-type': type }, form))).toBe('415 json_required');
    }
    // A JSON body sent under a form's type is refused the same: the type decides, not the content.
    const disguised = new TextEncoder().encode(JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }));
    expect(await outcome(await user.request('POST', '/session/sign-in', undefined, { 'content-type': 'text/plain' }, disguised))).toBe('415 json_required');
    // Nothing happened: one chat, and the session was not ended.
    expect(await user.json<unknown[]>('GET', '/chats')).toHaveLength(1);

    // JSON works as before, with or without a character set, and so does a request with no body.
    expect((await user.createChat()).id).toBeTruthy();
    expect((await user.request('PATCH', `/chats/${chat.id}`, undefined, { 'content-type': 'application/json; charset=utf-8' }, new TextEncoder().encode('{"title":"Renamed"}'))).status).toBe(200);
    expect((await user.request('POST', '/session')).status).toBe(200);

    // An attachment is a file of any type, the types a form sends included.
    const upload = (type: string, data: Uint8Array): Promise<Response> =>
      user.request('POST', `/chats/${chat.id}/attachments`, undefined, { 'content-type': type, 'x-file-name': 'file' }, data);
    const image = await upload('image/png', PNG);
    const stored = (await image.json()) as { id: string; mediaType: string };
    expect([image.status, stored.mediaType]).toEqual([201, 'image/png']);
    expect((await upload('text/plain', new TextEncoder().encode('notes'))).status).toBe(201);
    // Only the upload itself: removing an attachment is a route like the rest.
    expect(await outcome(await user.request('DELETE', `/chats/${chat.id}/attachments/${stored.id}`, undefined, { 'content-type': 'text/plain' }, form))).toBe('415 json_required');
    expect((await user.request('GET', `/chats/${chat.id}/attachments/${stored.id}`)).status).toBe(200);

    expect((await user.request('POST', '/session/sign-out')).status).toBe(204);
    expect((await user.request('GET', '/chats')).status).toBe(401);
  });

  it('refuses a state-changing request a browser marks as coming from elsewhere, with or without an Origin', async () => {
    const config = await start();
    const user = await TestUser.signIn(api.url);
    const body = { agentId: 'claude-code', modelId: 'claude-sonnet-5-5' };
    const create = (headers: Record<string, string>): Promise<Response> => user.request('POST', '/chats', body, headers);
    const own = config.webOrigins[0] ?? '';

    // No Origin, but the browser says the request was caused by another site or a sibling origin.
    for (const site of ['cross-site', 'same-site']) {
      expect(await outcome(await create({ 'sec-fetch-site': site }))).toBe('403 origin_not_allowed');
      expect(await outcome(await user.request('POST', '/session/sign-out', undefined, { 'sec-fetch-site': site }))).toBe('403 origin_not_allowed');
      expect(await outcome(await user.request('POST', '/session/sign-in', { email: ADMIN_EMAIL, password: ADMIN_PASSWORD }, { 'sec-fetch-site': site }))).toBe('403 origin_not_allowed');
    }
    expect(await outcome(await create({ origin: 'https://elsewhere.example' }))).toBe('403 origin_not_allowed');
    expect(await outcome(await create({ origin: 'https://elsewhere.example', 'sec-fetch-site': 'same-origin' }))).toBe('403 origin_not_allowed');
    expect(await user.json<unknown[]>('GET', '/chats')).toHaveLength(0);

    // The app's own pages, and a client that is not a browser and sends neither header.
    expect(await outcome(await create({ origin: own, 'sec-fetch-site': 'same-origin' }))).toBe('201');
    expect(await outcome(await create({ origin: own, 'sec-fetch-site': 'same-site' }))).toBe('201');
    expect(await outcome(await create({ 'sec-fetch-site': 'same-origin' }))).toBe('201');
    expect(await outcome(await create({}))).toBe('201');
    // Reading is not refused on these grounds: a link from elsewhere may open the app.
    expect((await user.request('GET', '/chats', undefined, { 'sec-fetch-site': 'cross-site' })).status).toBe(200);
    expect(await user.json<unknown[]>('GET', '/chats')).toHaveLength(4);
  });
});
