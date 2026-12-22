import { createHash, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Sessions } from '../src/auth/principal.js';
import { clientAddress } from '../src/common/client-address.js';
import type { AppConfig } from '../src/config/app-config.js';
import { Database } from '../src/database/database.js';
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

describe('sign-in from a browser the account is known on', () => {
  const OTHER_EMAIL = 'other-admin@example.test';
  const WRONG = 'a wrong password';
  const DEVICE = 'incorta_device=';

  interface Reply {
    status: number;
    body: string;
    /** Every cookie the reply set, in the order it set them. */
    cookies: string[];
    /** The `name=value` of the two cookies a sign-in can set; empty when it set none. */
    session: string;
    device: string;
  }
  const read = async (response: Response): Promise<Reply> => {
    const cookies = response.headers.getSetCookie();
    const pair = (name: string): string => (cookies.find((cookie) => cookie.startsWith(`${name}=`)) ?? '').split(';')[0] ?? '';
    return { status: response.status, body: await response.text(), cookies, session: pair('incorta_session'), device: pair('incorta_device') };
  };
  /** A sign-in from the client at `address`, as a reverse proxy would pass it on, showing `cookie` if there is one. */
  const attempt = async (address: string, email: string, password: string, cookie = ''): Promise<Reply> =>
    read(
      await fetch(`${api.url}/api/session/sign-in`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': address, ...(cookie === '' ? {} : { cookie }) },
        body: JSON.stringify({ email, password }),
      }),
    );
  /** Strangers at the first `addresses` addresses of a network, each guessing wrong `each` times. */
  const strangers = async (network: string, addresses: number, email: string, each = 1): Promise<number[]> => {
    const statuses: number[] = [];
    for (let address = 1; address <= addresses; address += 1) {
      for (let guess = 0; guess < each; guess += 1) statuses.push((await attempt(`${network}.${address}`, email, WRONG)).status);
    }
    return statuses;
  };
  const failures = async (): Promise<number> => (await api.database.query(`select 1 from audit_log where action = 'sign_in_failed'`)).rowCount ?? 0;
  /** How many browsers an account is known on. */
  const devices = async (email: string): Promise<number> =>
    (await api.database.query(`select 1 from sign_in_devices join users on users.id = sign_in_devices.user_id where users.email = $1`, [email])).rowCount ?? 0;
  const whoAmI = async (cookie: string): Promise<number> => {
    const response = await fetch(`${api.url}/api/session`, { method: 'POST', headers: { cookie } });
    await response.arrayBuffer();
    return response.status;
  };
  const startWithAdmin = async (signIns: number, overrides: Partial<NodeJS.ProcessEnv> = {}): Promise<void> => {
    await start({ RATE_LIMIT_SIGN_INS_PER_QUARTER_HOUR: String(signIns), TRUSTED_PROXY_HOPS: '1', ...overrides });
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
  };
  /** A regular user, and the administrator who made it: only regular users can be disabled or reset from the control center. */
  const startWithUser = async (email: string): Promise<{ admin: TestUser; id: string; password: string }> => {
    await startWithAdmin(1);
    const admin = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
    if (admin === undefined) throw new Error('The administrator could not sign in.');
    return { admin, ...(await admin.json<{ id: string; password: string }>('POST', '/admin/users', { email })) };
  };

  it('lets the owner in from a browser they used before while strangers hold the account at its limit, and from no other', async () => {
    await startWithAdmin(1);
    const first = await attempt('198.51.100.7', ADMIN_EMAIL, ADMIN_PASSWORD);
    expect(first.status).toBe(200);
    // The session cookie first, then the one that makes the browser known: long-lived, out of
    // reach of scripts and of other sites, and sent to the sign-in routes only.
    expect(first.cookies).toHaveLength(2);
    expect(first.cookies[0]).toMatch(/^incorta_session=/);
    expect(first.cookies[1]).toMatch(/^incorta_device=[\w-]{43};/);
    for (const attribute of ['Max-Age=7776000', 'Path=/api/session', 'HttpOnly', 'SameSite=Strict']) expect(first.cookies[1]?.split('; ')).toContain(attribute);
    expect(first.cookies[1]).not.toContain('Secure');
    // Only a hash of it is stored.
    const token = first.device.slice(DEVICE.length);
    const stored = await api.database.query<{ hash: string }>(`select encode(token_hash, 'hex') as hash from sign_in_devices`);
    expect(stored.rows).toEqual([{ hash: createHash('sha256').update(token).digest('hex') }]);
    // It is not a session: shown alone, or passed off as one, it opens nothing.
    expect(await whoAmI(first.device)).toBe(401);
    expect(await whoAmI(`incorta_session=${token}`)).toBe(401);
    expect(await whoAmI(first.session)).toBe(200);

    // Strangers at ten addresses use up what the account allows; the eleventh is refused.
    expect(await strangers('203.0.113', 11, ADMIN_EMAIL)).toEqual([...Array<number>(10).fill(401), 429]);
    // The limit that remains: in a browser the account is not known on, the owner is refused
    // with the right password for the rest of the quarter hour.
    expect((await attempt('198.51.100.8', ADMIN_EMAIL, ADMIN_PASSWORD)).status).toBe(429);

    // Signing out leaves the browser known.
    const signedOut = await read(await fetch(`${api.url}/api/session/sign-out`, { method: 'POST', headers: { cookie: `${first.session}; ${first.device}` } }));
    expect(signedOut.status).toBe(204);
    expect(signedOut.cookies.filter((cookie) => cookie.startsWith(DEVICE))).toEqual([]);
    // In that browser the owner gets in, from whatever address, and is not given a second cookie.
    const back = await attempt('198.51.100.9', ADMIN_EMAIL, ADMIN_PASSWORD, first.device);
    expect(back.status).toBe(200);
    expect(back.cookies).toHaveLength(1);
    expect(await whoAmI(back.session)).toBe(200);
    expect(await devices(ADMIN_EMAIL)).toBe(1);

    // Their getting in gave nothing back to the strangers, nor to the owner elsewhere.
    expect((await attempt('203.0.113.12', ADMIN_EMAIL, WRONG)).status).toBe(429);
    expect((await attempt('198.51.100.10', ADMIN_EMAIL, ADMIN_PASSWORD)).status).toBe(429);
    expect(await failures()).toBe(10);
  });

  it('marks the cookie for HTTPS only when the app is served over HTTPS', async () => {
    await startWithAdmin(1, { WEB_ORIGIN: 'https://workspace.example.test' });
    const reply = await attempt('198.51.100.7', ADMIN_EMAIL, ADMIN_PASSWORD);
    expect(reply.cookies[0]).toMatch(/^__Host-incorta_session=/);
    expect(reply.cookies[1]).toMatch(/^__Host-incorta_device=/);
    for (const cookie of reply.cookies) for (const attribute of ['Secure', 'Path=/', 'HttpOnly', 'SameSite=Strict']) expect(cookie.split('; ')).toContain(attribute);
  });

  it('holds what a known browser gets wrong against that browser alone, and refuses it past its own limit', async () => {
    await startWithAdmin(2);
    const laptop = await attempt('198.51.100.7', ADMIN_EMAIL, ADMIN_PASSWORD);
    const phone = await attempt('198.51.100.8', ADMIN_EMAIL, ADMIN_PASSWORD);

    // Two wrong, as anywhere else; then the browser is refused, with the right password and from another address as well.
    const guesses: number[] = [];
    for (let guess = 0; guess < 3; guess += 1) guesses.push((await attempt('198.51.100.7', ADMIN_EMAIL, WRONG, laptop.device)).status);
    expect(guesses).toEqual([401, 401, 429]);
    expect((await attempt('198.51.100.7', ADMIN_EMAIL, ADMIN_PASSWORD, laptop.device)).status).toBe(429);
    expect((await attempt('198.51.100.20', ADMIN_EMAIL, ADMIN_PASSWORD, laptop.device)).status).toBe(429);
    expect(await failures()).toBe(2);

    // Nobody else is held to it: not a browser that is not known, even at the same address, and
    // not the other known browser. That one's own count is not wiped by getting it right either:
    // two wrong in the window are two wrong, so a stolen cookie is never worth more than that.
    expect((await attempt('198.51.100.7', ADMIN_EMAIL, ADMIN_PASSWORD)).status).toBe(200);
    const onPhone: number[] = [];
    for (const password of [WRONG, ADMIN_PASSWORD, WRONG, ADMIN_PASSWORD]) onPhone.push((await attempt('198.51.100.8', ADMIN_EMAIL, password, phone.device)).status);
    expect(onPhone).toEqual([401, 200, 401, 429]);
    expect(await failures()).toBe(4);

    // And nothing was taken from, or added to, what strangers may get wrong: ten addresses, twice each.
    expect(await strangers('203.0.113', 10, ADMIN_EMAIL, 2)).toEqual(Array<number>(20).fill(401));
    expect((await attempt('203.0.113.11', ADMIN_EMAIL, WRONG)).status).toBe(429);
    expect(await failures()).toBe(24);
  });

  it('takes a cookie only for the account it was given for, and one that is made up or altered for nothing', async () => {
    await startWithAdmin(1);
    await api.app.get(Sessions).createAdmin(OTHER_EMAIL, ADMIN_PASSWORD);
    const mine = await attempt('198.51.100.7', ADMIN_EMAIL, ADMIN_PASSWORD);
    const theirs = await attempt('198.51.100.8', OTHER_EMAIL, ADMIN_PASSWORD);
    const token = mine.device.slice(DEVICE.length);
    expect(await strangers('203.0.113', 10, ADMIN_EMAIL)).toEqual(Array<number>(10).fill(401));

    // With the account at its limit, only a cookie that counts gets the right password in. None
    // of these does: another account's, a made-up one, an altered one, the stored hash, nothing.
    const worthless = [
      theirs.device,
      `${DEVICE}${randomBytes(32).toString('base64url')}`,
      `${DEVICE}${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`,
      `${DEVICE}${token}x`,
      `${DEVICE}${createHash('sha256').update(token).digest('hex')}`,
      `${DEVICE}${createHash('sha256').update(token).digest('base64url')}`,
      DEVICE,
    ];
    for (const [index, cookie] of worthless.entries()) {
      const reply = await attempt(`198.51.100.${20 + index}`, ADMIN_EMAIL, ADMIN_PASSWORD, cookie);
      expect([cookie, reply.status, reply.cookies]).toEqual([cookie, 429, []]);
    }
    expect((await attempt('198.51.100.40', ADMIN_EMAIL, ADMIN_PASSWORD, mine.device)).status).toBe(200);

    // A cookie that does not count is no cookie, not a fault: where nothing is at its limit the sign-in goes on as ever.
    const shared = await attempt('198.51.100.41', OTHER_EMAIL, ADMIN_PASSWORD, mine.device);
    expect(shared.status).toBe(200);
    // That browser is now known to both accounts, each by a token of its own in the one cookie.
    expect(shared.device.slice(DEVICE.length).split('.')).toEqual([expect.stringMatching(/^[\w-]{43}$/), token]);
    expect(await strangers('192.0.2', 10, OTHER_EMAIL)).toEqual(Array<number>(10).fill(401));
    expect((await attempt('198.51.100.42', OTHER_EMAIL, ADMIN_PASSWORD)).status).toBe(429);
    expect((await attempt('198.51.100.43', OTHER_EMAIL, ADMIN_PASSWORD, mine.device)).status).toBe(429);
    expect((await attempt('198.51.100.44', OTHER_EMAIL, ADMIN_PASSWORD, shared.device)).status).toBe(200);
    expect((await attempt('198.51.100.45', ADMIN_EMAIL, ADMIN_PASSWORD, shared.device)).status).toBe(200);
  });

  it('bounds the guesses at one account in one window, with and without stolen cookies', async () => {
    const limit = 2;
    await startWithAdmin(limit);
    // Seven browsers sign in. The account stays known on the newest five; the first two are strangers again.
    const browsers: Reply[] = [];
    for (let browser = 1; browser <= 7; browser += 1) browsers.push(await attempt(`198.51.100.${browser}`, ADMIN_EMAIL, ADMIN_PASSWORD));
    expect(browsers.map((browser) => browser.status)).toEqual(Array<number>(7).fill(200));
    expect(await devices(ADMIN_EMAIL)).toBe(5);

    // Without a cookie: ten times the limit, however many addresses the guesses come from.
    expect(await strangers('203.0.113', 12, ADMIN_EMAIL, limit)).toEqual([...Array<number>(10 * limit).fill(401), ...Array<number>(2 * limit).fill(429)]);
    expect(await failures()).toBe(10 * limit);

    // With every cookie the account ever gave out in the guesser's hands: the limit once more for
    // each of the five that still count, each try from an address not seen before, and nothing
    // for the two that were replaced.
    const stolen: number[][] = [];
    for (const [index, browser] of browsers.entries()) {
      const statuses: number[] = [];
      for (let guess = 0; guess <= limit; guess += 1) statuses.push((await attempt(`192.0.2.${index * 10 + guess + 1}`, ADMIN_EMAIL, WRONG, browser.device)).status);
      stolen.push(statuses);
    }
    expect(stolen).toEqual([[429, 429, 429], [429, 429, 429], ...Array<number[]>(5).fill([401, 401, 429])]);
    // The whole of it: (10 + 5) x the limit in a quarter hour, which is 75 guesses at the default
    // limit of 5. The first 10 x the limit are what it was before; each further one needs a
    // cookie taken out of one of the owner's own browsers.
    expect(await failures()).toBe(15 * limit);
    // After that nothing is looked at any more, whatever is shown.
    for (const browser of browsers) expect((await attempt('192.0.2.200', ADMIN_EMAIL, ADMIN_PASSWORD, browser.device)).status).toBe(429);
    expect((await attempt('192.0.2.201', ADMIN_EMAIL, ADMIN_PASSWORD)).status).toBe(429);
    expect(await failures()).toBe(15 * limit);
  });

  it('forgets every browser of an account when an administrator resets its password, on the host as well', async () => {
    const { admin, id, password } = await startWithUser('rosa@example.test');
    const known = await attempt('198.51.100.7', 'rosa@example.test', password);
    const adminKnown = await attempt('198.51.100.8', ADMIN_EMAIL, ADMIN_PASSWORD);
    // The administrator is known on two browsers: this one, and the one that created the user.
    expect([known.status, adminKnown.status, await devices('rosa@example.test'), await devices(ADMIN_EMAIL)]).toEqual([200, 200, 1, 2]);

    const reset = await admin.json<{ password: string }>('POST', `/admin/users/${id}/password-reset`);
    expect(await devices('rosa@example.test')).toBe(0);
    expect(await strangers('203.0.113', 10, 'rosa@example.test')).toEqual(Array<number>(10).fill(401));
    // The old cookie with the new password: a stranger like any other.
    expect((await attempt('198.51.100.9', 'rosa@example.test', reset.password, known.device)).status).toBe(429);

    // `pnpm admin:create` on an existing administrator is a reset too.
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, 'another synthetic test password');
    expect(await devices(ADMIN_EMAIL)).toBe(0);
    expect(await strangers('192.0.2', 10, ADMIN_EMAIL)).toEqual(Array<number>(10).fill(401));
    expect((await attempt('198.51.100.10', ADMIN_EMAIL, 'another synthetic test password', adminKnown.device)).status).toBe(429);
  });

  /** Runs `meanwhile` once, at the moment an account's stored password has been read and not yet compared. */
  const whilePasswordIsChecked = (meanwhile: () => Promise<void>): (() => number) => {
    const query = api.database.query.bind(api.database);
    let times = 0;
    vi.spyOn(api.database, 'query').mockImplementation(async (text: string, values?: unknown[]) => {
      const result = await query(text, values);
      if (times === 0 && text.includes('password_hash as "passwordHash"')) {
        times += 1;
        await meanwhile();
      }
      return result;
    });
    return () => times;
  };

  it('ends an account\'s lockout when an administrator resets its password, and gives the attacking addresses nothing back', async () => {
    const { admin, id, password } = await startWithUser('uma@example.test');
    const owner = '198.51.100.7';
    expect(await strangers('203.0.113', 10, 'uma@example.test')).toEqual(Array<number>(10).fill(401));
    // Refused before the password is looked at, so these are no mistakes of the owner's either.
    for (let time = 0; time < 3; time += 1) expect((await attempt(owner, 'uma@example.test', password)).status).toBe(429);

    // Nobody who is not an administrator can bring that about.
    expect((await fetch(`${api.url}/api/admin/users/${id}/password-reset`, { method: 'POST' })).status).toBe(401);
    expect((await attempt('198.51.100.8', 'uma@example.test', password)).status).toBe(429);

    const reset = await admin.json<{ password: string }>('POST', `/admin/users/${id}/password-reset`);
    // Each attacking address has had its guess at this account and gets no other.
    const looked = await failures();
    expect(await strangers('203.0.113', 10, 'uma@example.test')).toEqual(Array<number>(10).fill(429));
    expect(await failures()).toBe(looked);
    expect((await attempt(owner, 'uma@example.test', reset.password)).status).toBe(200);
    // The new password has a full bound of its own, no more.
    expect(await strangers('192.0.2', 11, 'uma@example.test')).toEqual([...Array<number>(10).fill(401), 429]);
    const audit = await api.database.query(`select detail from audit_log where action = 'user_password_reset'`);
    expect(audit.rows).toEqual([{ detail: { signInCountCleared: true } }]);
  });

  it('ends an administrator\'s lockout when the host command sets the password, although it is another process', async () => {
    const config = await start({ RATE_LIMIT_SIGN_INS_PER_QUARTER_HOUR: '1', TRUSTED_PROXY_HOPS: '1' });
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    expect(await strangers('203.0.113', 10, ADMIN_EMAIL)).toEqual(Array<number>(10).fill(401));
    expect((await attempt('198.51.100.7', ADMIN_EMAIL, ADMIN_PASSWORD)).status).toBe(429);

    // As `scripts/create-admin.ts` does it: its own connection, and nothing of the running API.
    const host = new Database(config);
    try {
      await new Sessions(host, config).createAdmin(ADMIN_EMAIL, 'another synthetic test password');
    } finally {
      await host.close();
    }
    expect(await strangers('203.0.113', 10, ADMIN_EMAIL)).toEqual(Array<number>(10).fill(429));
    expect((await attempt('198.51.100.7', ADMIN_EMAIL, 'another synthetic test password')).status).toBe(200);
  });

  it('gives no session to a sign-in whose password was replaced, or its account disabled, while it was being checked', async () => {
    const { admin, id, password } = await startWithUser('vera@example.test');
    const sessions = async (): Promise<number> => (await api.database.query('select 1 from auth_sessions where user_id = $1', [id])).rowCount ?? 0;

    const disabled = whilePasswordIsChecked(async () => {
      expect((await admin.request('PUT', `/admin/users/${id}/status`, { enabled: false })).status).toBe(204);
    });
    expect((await attempt('198.51.100.7', 'vera@example.test', password)).status).toBe(401);
    expect([disabled(), await sessions()]).toEqual([1, 0]);
    vi.restoreAllMocks();
    expect((await admin.request('PUT', `/admin/users/${id}/status`, { enabled: true })).status).toBe(204);

    const reset = whilePasswordIsChecked(async () => {
      await admin.json('POST', `/admin/users/${id}/password-reset`);
    });
    expect((await attempt('198.51.100.8', 'vera@example.test', password)).status).toBe(401);
    expect([reset(), await sessions()]).toEqual([1, 0]);
    vi.restoreAllMocks();
  });

  it('does not let a password change that was under way replace the password an administrator just set', async () => {
    const { admin, id, password } = await startWithUser('wael@example.test');
    const thief = await attempt('198.51.100.7', 'wael@example.test', password);
    let fresh = '';
    whilePasswordIsChecked(async () => {
      fresh = (await admin.json<{ password: string }>('POST', `/admin/users/${id}/password-reset`)).password;
    });
    const changed = await read(
      await fetch(`${api.url}/api/session/password`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: thief.session },
        body: JSON.stringify({ currentPassword: password, newPassword: 'a password the thief chose' }),
      }),
    );
    vi.restoreAllMocks();
    expect(changed.status).toBe(403);
    expect((await attempt('198.51.100.8', 'wael@example.test', 'a password the thief chose')).status).toBe(401);
    expect((await attempt('198.51.100.9', 'wael@example.test', fresh)).status).toBe(200);
  });

  it('forgets every browser of an account when it is disabled, and does not bring them back when it is enabled', async () => {
    const { admin, id, password } = await startWithUser('sami@example.test');
    const known = await attempt('198.51.100.7', 'sami@example.test', password);
    expect([known.status, await devices('sami@example.test')]).toEqual([200, 1]);

    expect((await admin.request('PUT', `/admin/users/${id}/status`, { enabled: false })).status).toBe(204);
    expect(await devices('sami@example.test')).toBe(0);
    expect((await admin.request('PUT', `/admin/users/${id}/status`, { enabled: true })).status).toBe(204);
    expect(await devices('sami@example.test')).toBe(0);

    expect(await strangers('203.0.113', 10, 'sami@example.test')).toEqual(Array<number>(10).fill(401));
    expect((await attempt('198.51.100.9', 'sami@example.test', password, known.device)).status).toBe(429);
  });

  it('forgets every browser of an account when its owner changes the password, and keeps the one they did it in', async () => {
    const { password } = await startWithUser('tala@example.test');
    const elsewhere = await attempt('198.51.100.7', 'tala@example.test', password);
    const here = await attempt('198.51.100.8', 'tala@example.test', password);
    expect(await devices('tala@example.test')).toBe(2);

    const chosen = 'a password tala chose herself';
    const changed = await read(
      await fetch(`${api.url}/api/session/password`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: `${here.session}; ${here.device}` },
        body: JSON.stringify({ currentPassword: password, newPassword: chosen }),
      }),
    );
    // The reply carries a new cookie for this browser and nothing else; the old ones are gone.
    expect([changed.status, changed.cookies.length, changed.session]).toEqual([204, 1, '']);
    expect(changed.device).toMatch(/^incorta_device=[\w-]{43}\./);
    expect(changed.device).not.toBe(here.device);
    expect(await devices('tala@example.test')).toBe(1);

    expect(await strangers('203.0.113', 10, 'tala@example.test')).toEqual(Array<number>(10).fill(401));
    expect((await attempt('198.51.100.20', 'tala@example.test', chosen, elsewhere.device)).status).toBe(429);
    expect((await attempt('198.51.100.21', 'tala@example.test', chosen, here.device)).status).toBe(429);
    expect((await attempt('198.51.100.22', 'tala@example.test', chosen, changed.device)).status).toBe(200);
  });

  it('answers the same for an account that exists and one that does not, whatever cookie is shown', async () => {
    await startWithAdmin(2);
    await api.app.get(Sessions).createAdmin(OTHER_EMAIL, ADMIN_PASSWORD);
    const known = await attempt('198.51.100.7', ADMIN_EMAIL, ADMIN_PASSWORD);
    const plain = (await attempt('198.51.100.8', 'nobody-0@example.test', WRONG)).body;

    // No cookie, a made-up one, and a real one of another account: each shown to an account that
    // exists and to one that does not, up to and past the limit. Status, body and cookies are the
    // same at every step, and the same as without any cookie.
    const cookies = ['', `${DEVICE}${randomBytes(32).toString('base64url')}`, known.device];
    for (const [index, cookie] of cookies.entries()) {
      const real: Reply[] = [];
      const none: Reply[] = [];
      for (let guess = 0; guess < 3; guess += 1) {
        real.push(await attempt(`203.0.113.${index + 1}`, OTHER_EMAIL, WRONG, cookie));
        none.push(await attempt(`192.0.2.${index + 1}`, `nobody-${index + 1}@example.test`, WRONG, cookie));
      }
      expect(real.map((reply) => reply.status)).toEqual([401, 401, 429]);
      expect(real).toEqual(none);
      expect(real[0]).toEqual({ status: 401, body: plain, cookies: [], session: '', device: '' });
    }
    // A cookie that counts changes which limit applies, never the answer: wrong is wrong in the same words.
    expect(await attempt('198.51.100.9', ADMIN_EMAIL, WRONG, known.device)).toEqual({ status: 401, body: plain, cookies: [], session: '', device: '' });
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

describe('turns at the edge', () => {
  it('starts no turn for an account that was disabled while the turn waited to be admitted', async () => {
    await start();
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const admin = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
    if (admin === undefined) throw new Error('The administrator could not sign in.');
    const created = await admin.json<{ id: string; password: string }>('POST', '/admin/users', { email: 'yara@example.test' });
    const yara = await TestUser.signInAs(api.url, 'yara@example.test', created.password);
    if (yara === undefined) throw new Error('The user could not sign in.');
    const chat = await yara.createChat();

    // Another admission is going on, so this one waits behind it with its session already checked.
    let sending: Promise<Response> | undefined;
    let disabling: Promise<Response> | undefined;
    await api.database.transaction(async (client) => {
      await client.query(`select pg_advisory_xact_lock(hashtext('turn-admission'))`);
      sending = yara.send(chat.id, 'hold');
      await until(async () => ((await api.database.query(`select 1 from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())`)).rowCount ?? 0) > 0);
      disabling = admin.request('PUT', `/admin/users/${created.id}/status`, { enabled: false });
      await until(async () => (await api.database.query('select 1 from users where id = $1 and disabled_at is not null', [created.id])).rowCount === 1);
      // Time enough for the disabling to have looked for running turns, if it does not wait for this one.
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    const [sent, disabled] = await Promise.all([sending, disabling]);
    const turns = await api.database.query('select status from turns where owner_id = $1', [created.id]);
    expect([disabled?.status, sent?.status, turns.rows]).toEqual([204, 401, []]);
  });

  it('keeps a conversation whose text the database cannot hold as it is', async () => {
    await start();
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const user = await TestUser.signInAs(api.url, ADMIN_EMAIL, ADMIN_PASSWORD);
    if (user === undefined) throw new Error('The user could not sign in.');
    const chat = await user.createChat();
    const running = await user.send(chat.id, 'ask');
    const open = (): Promise<{ messages: Array<{ role: string; parts: unknown[] }>; activeTurn: { id: string; pendingQuestion: { toolCallId: string } | null } | null }> =>
      user.json('GET', `/chats/${chat.id}`);
    await until(async () => (await open()).activeTurn?.pendingQuestion != null);
    const turn = (await open()).activeTurn;
    // A NUL and half a surrogate pair: what a program's raw output, or a cut one, can hold.
    const answered = await user.request('POST', `/chats/${chat.id}/turns/${turn?.id ?? ''}/answer`, {
      toolCallId: turn?.pendingQuestion?.toolCallId,
      output: 'before\u0000after\ud83d',
    });
    expect(answered.status).toBe(204);
    await readStream(running);
    const reply = (await open()).messages.find((message) => message.role === 'assistant');
    expect(JSON.stringify(reply?.parts)).toContain('before\ufffdafter\ufffd');
    expect(JSON.stringify(reply?.parts)).toContain('answer=');

    expect((await user.send(chat.id, 'a\u0000b')).status).toBe(200);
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

  it('refuses a request, reading included, that a browser marks as coming from elsewhere, with or without an Origin', async () => {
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
    // Reading as well: a preview can be on the application's site, where the cookie goes along.
    for (const headers of [{ 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }, { origin: 'https://elsewhere.example' }] as Array<Record<string, string>>) {
      expect(await outcome(await user.request('GET', '/chats', undefined, headers))).toBe('403 origin_not_allowed');
    }
    // An address the user typed or opened from a bookmark.
    expect((await user.request('GET', '/chats', undefined, { 'sec-fetch-site': 'none' })).status).toBe(200);
    expect(await user.json<unknown[]>('GET', '/chats')).toHaveLength(4);
  });

  it('takes a session only from the one cookie of that exact name, under its protected name over HTTPS', async () => {
    for (const [overrides, name, other] of [[{}, 'incorta_session', '__Host-incorta_session'], [{ WEB_ORIGIN: 'https://app.example.test' }, '__Host-incorta_session', 'incorta_session']] as const) {
      await start(overrides);
      await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
      const signedIn = await fetch(`${api.url}/api/session/sign-in`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
      });
      const token = /=([\w-]{43});/.exec(signedIn.headers.getSetCookie()[0] ?? '')?.[1] ?? '';
      const status = async (cookie: string): Promise<number> => (await fetch(`${api.url}/api/chats`, { headers: { cookie } })).status;
      expect(await status(`theme=dark; ${name}=${token}; last=1`), name).toBe(200);
      // Twice: one of the two was planted, and nothing says which. Another name, or one that only looks the same: not it.
      for (const cookie of [`${name}=${token}; ${name}=planted`, `${name}=planted; ${name}=${token}`, `${other}=${token}`, `${name.toUpperCase()}=${token}`, `\u00a0${name}=${token}`, `=${name}=${token}`, `${name}=`, name]) {
        expect([cookie.replace(token, 'token'), await status(cookie)]).toEqual([cookie.replace(token, 'token'), 401]);
      }
    }
  });
});
