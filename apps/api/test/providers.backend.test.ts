import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createClient } from 'redis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MODELS } from '../src/agents/catalog.js';
import { Sessions } from '../src/auth/principal.js';
import { RateLimiter } from '../src/common/rate-limiter.js';
import type { AppConfig } from '../src/config/app-config.js';
import { RekeyUnreadableError, rekeyCredentials } from '../src/providers/credential-rekey.js';
import { ProviderRegistry, type ProvidersView, type ProviderStatus } from '../src/providers/provider-registry.js';
import type { ProviderDestinations } from '../src/turns/provider-destination.js';
import { resetTestData, startApi, TEST_API_KEY, type TestApi, testConfig, TestUser, until } from './support/backend.js';
import { ScriptedRunner } from './support/scripted-runner.js';

const ADMIN_EMAIL = 'providers-admin@example.test';
const ADMIN_PASSWORD = 'a synthetic test password';

/** Synthetic credentials. Each must end up nowhere but in the request that carried it and, encrypted, in its row. */
const FIRST_KEY = 'canary-stored-provider-key-one-4f1c9a';
const SECOND_KEY = 'canary-stored-provider-key-two-b82e07';
const OTHER_KEY = 'canary-stored-provider-key-three-66d1';
/** Text only the stand-in says. None of what a provider answers may reach a client. */
const PROVIDER_TEXT = 'stand-in-error-text-9d3e';

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
}
type Behaviour = 'models' | 'unauthorized' | 'redirect' | 'error' | 'garbage' | 'oversize';

/** A local stand-in for a provider's list-models endpoint. It records what it was sent and answers as told. */
class StandIn {
  readonly seen: Seen[] = [];
  behaviour: Behaviour = 'models';
  redirectTo = '';
  private readonly server: Server;

  constructor(models: string[] = []) {
    this.server = createServer((request, response) => {
      this.seen.push({ method: request.method ?? '', url: request.url ?? '', headers: request.headers });
      switch (this.behaviour) {
        case 'models':
          response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: models.map((id) => ({ id })), has_more: false }));
          return;
        case 'unauthorized':
          response.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: PROVIDER_TEXT } }));
          return;
        case 'redirect':
          response.writeHead(302, { location: `${this.redirectTo}/v1/models` }).end();
          return;
        case 'error':
          response.writeHead(500, { 'content-type': 'text/plain' }).end(PROVIDER_TEXT);
          return;
        case 'garbage':
          response.writeHead(200, { 'content-type': 'application/json' }).end(`<html>${PROVIDER_TEXT}</html>`);
          return;
        case 'oversize':
          response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'gpt-5.6-sol' }], padding: 'x'.repeat(2 * 1024 * 1024) }));
          return;
      }
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      this.server.close(() => {
        resolve();
      });
    });
  }
}

/** Everything under the test prefix in Redis, whatever type each key has. */
async function dumpRedis(config: AppConfig): Promise<string> {
  const redis = createClient({ url: config.redisUrl });
  await redis.connect();
  try {
    let dump = '';
    for await (const keys of redis.scanIterator({ MATCH: `${config.redisKeyPrefix}*` })) {
      for (const key of keys) {
        const type = await redis.type(key);
        dump += key;
        if (type === 'string') dump += String(await redis.get(key));
        else if (type === 'stream') dump += JSON.stringify(await redis.xRange(key, '-', '+'));
        else if (type === 'hash') dump += JSON.stringify(await redis.hGetAll(key));
        else if (type === 'list') dump += JSON.stringify(await redis.lRange(key, 0, -1));
        else if (type === 'set') dump += JSON.stringify(await redis.sMembers(key));
        else if (type === 'zset') dump += JSON.stringify(await redis.zRange(key, 0, -1));
      }
    }
    return dump;
  } finally {
    redis.destroy();
  }
}

/** Every route, with a body it would accept. */
const ROUTES: ReadonlyArray<[method: string, path: string, body?: unknown]> = [
  ['GET', '/admin/providers'],
  ['POST', '/admin/providers/openai/add'],
  ['PUT', '/admin/providers/openai', { enabled: false }],
  ['DELETE', '/admin/providers/openai'],
  ['PUT', '/admin/providers/openai/credential', { apiKey: OTHER_KEY }],
  ['DELETE', '/admin/providers/openai/credential'],
  ['POST', '/admin/providers/openai/test'],
  ['POST', '/admin/providers/openai/discover'],
];

describe('providers and API keys', () => {
  const config = testConfig({ RATE_LIMIT_ADMIN_REQUESTS_PER_MINUTE: '100000' });
  const provider = new StandIn(['gpt-5.6-sol', 'gpt-not-in-catalog', 'claude-sonnet-5-5', 'not an id <script>']);
  const elsewhere = new StandIn();
  let destinations: ProviderDestinations;
  let api: TestApi;
  let admin: TestUser;
  let adminId: string;
  let user: TestUser;
  let registry: ProviderRegistry;
  const runner = new ScriptedRunner();
  /** Every response body an administrator or anyone else was sent. */
  let responses = '';

  const call = async (method: string, path: string, body?: unknown, who: TestUser = admin): Promise<{ status: number; code: string; view: ProvidersView }> => {
    const response = await who.request(method, path, body);
    const text = await response.text();
    responses += text;
    const parsed = (text === '' ? {} : JSON.parse(text)) as { code?: string } & ProvidersView;
    return { status: response.status, code: parsed.code ?? '', view: parsed };
  };
  const outcome = async (method: string, path: string, body?: unknown): Promise<string> => {
    const { status, code } = await call(method, path, body);
    return code === '' ? String(status) : `${status} ${code}`;
  };
  const statusOf = async (id: string): Promise<ProviderStatus> => {
    const found = (await call('GET', '/admin/providers')).view.providers.find((candidate) => candidate.id === id);
    if (found === undefined) throw new Error(`${id} is not listed.`);
    return found;
  };
  const audited = async (action: string): Promise<Array<{ target: string | null; detail: Record<string, unknown> | null; actor: string | null }>> => {
    const { rows } = await api.database.query<{ target: string | null; detail: Record<string, unknown> | null; actor: string | null }>(
      'select target, detail, actor_id as actor from audit_log where action = $1 order by id',
      [action],
    );
    return rows;
  };
  const clearProviders = async (): Promise<void> => {
    await api.database.query('delete from provider_credentials');
    await api.database.query('delete from provider_configs');
    await registry.reload();
  };
  const signInAdmin = async (url: string): Promise<TestUser> => {
    const signedIn = await TestUser.signInAs(url, ADMIN_EMAIL, ADMIN_PASSWORD);
    if (signedIn === undefined) throw new Error('The administrator could not sign in.');
    return signedIn;
  };

  beforeAll(async () => {
    const origin = await provider.start();
    provider.redirectTo = await elsewhere.start();
    destinations = { mode: 'stand-in', origins: { anthropic: origin, openai: origin } };
    await resetTestData(config);
    api = await startApi(config, runner, 0, destinations);
    registry = api.app.get(ProviderRegistry);
    await clearProviders();
    await api.app.get(Sessions).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    admin = await signInAdmin(api.url);
    user = await TestUser.signIn(api.url);
    adminId = (await api.database.query<{ id: string }>('select id from users where email = $1', [ADMIN_EMAIL])).rows[0]?.id ?? '';
  });

  // The limit on provider requests has its own test; the others must not run into it.
  beforeEach(() => {
    api.app.get(RateLimiter).forget(`provider-probe:${adminId}`);
  });

  afterAll(async () => {
    // Other test files start from providers nobody has configured.
    await api.database.query('delete from provider_credentials');
    await api.database.query('delete from provider_configs');
    await api.close();
    await provider.stop();
    await elsewhere.stop();
  });

  it('answers 401 without a session and 403 to a regular user on every route, and changes nothing for either', async () => {
    for (const [method, path, body] of ROUTES) {
      const response = await fetch(`${api.url}/api${path}`, {
        method,
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      });
      responses += await response.text();
      expect(`${method} ${path} ${response.status}`).toBe(`${method} ${path} 401`);
      const asUser = await call(method, path, body, user);
      expect(`${method} ${path} ${asUser.status} ${asUser.code}`).toBe(`${method} ${path} 403 admin_required`);
    }
    expect((await api.database.query('select 1 from provider_credentials')).rowCount).toBe(0);
    expect((await api.database.query('select 1 from provider_configs')).rowCount).toBe(0);
    expect(provider.seen).toEqual([]);
  });

  it('starts from the environment: a provider nobody configured is enabled and runs on the host key, if there is one', async () => {
    const { view } = await call('GET', '/admin/providers');
    expect(view.storageAvailable).toBe(true);
    expect(view.providers.map((entry) => entry.id)).toEqual(['anthropic', 'openai']);
    const [anthropic, openai] = view.providers;
    expect(anthropic).toMatchObject({
      label: 'Anthropic',
      state: 'enabled',
      credential: { source: 'environment', environmentPresent: true, stored: null, problem: null },
      lastTest: null,
      discovery: null,
      destination: { host: 'api.anthropic.com', methods: ['POST'], paths: ['/v1/messages'] },
    });
    expect(anthropic?.models.map((model) => model.id)).toEqual(MODELS.filter((model) => model.provider === 'anthropic').map((model) => model.id));
    expect(openai).toMatchObject({ state: 'enabled', credential: { source: 'none', environmentPresent: false, stored: null, problem: null } });
    expect(registry.apiKey('anthropic')).toBe(TEST_API_KEY);
    expect(registry.enabled('anthropic')).toBe(true);
    expect(registry.apiKey('openai')).toBeUndefined();
    expect(registry.enabled('openai')).toBe(true);
  });

  it('refuses any field that would aim a request somewhere, on every route that takes a body, and sends nothing', async () => {
    const aimed = [{ baseUrl: 'http://169.254.169.254/' }, { url: 'http://127.0.0.1:1/' }, { host: 'example.com' }, { headers: { host: 'example.com' } }, { path: '/v1/x' }];
    for (const extra of aimed) {
      expect(await outcome('PUT', '/admin/providers/openai/credential', { apiKey: OTHER_KEY, ...extra })).toBe('422 field_not_accepted');
      expect(await outcome('PUT', '/admin/providers/openai', { enabled: true, ...extra })).toBe('422 field_not_accepted');
      for (const path of ['/admin/providers/openai/test', '/admin/providers/anthropic/test', '/admin/providers/anthropic/discover', '/admin/providers/openai/add']) {
        expect(await outcome('POST', path, extra)).toBe('422 field_not_accepted');
      }
      expect(await outcome('DELETE', '/admin/providers/openai', extra)).toBe('422 field_not_accepted');
      expect(await outcome('DELETE', '/admin/providers/openai/credential', extra)).toBe('422 field_not_accepted');
    }
    expect(await outcome('PUT', '/admin/providers/google/credential', { apiKey: OTHER_KEY })).toBe('404 provider_not_found');
    expect(await outcome('POST', '/admin/providers/openrouter/test')).toBe('404 provider_not_found');
    expect(provider.seen).toEqual([]);
    expect((await api.database.query('select 1 from provider_credentials')).rowCount).toBe(0);
    expect((await api.database.query('select 1 from provider_configs')).rowCount).toBe(0);
  });

  it('refuses a value that is not shaped like a key, and repeats none of it back, valid JSON or not', async () => {
    for (const apiKey of ['canary-short', `canary-with space-${'x'.repeat(20)}`, `canary-tab\t${'x'.repeat(20)}`, `canary-\u00e9-${'x'.repeat(20)}`, `canary-${'x'.repeat(520)}`, 12345, null]) {
      expect(await outcome('PUT', '/admin/providers/openai/credential', { apiKey })).toBe('422 invalid_input');
    }
    expect(await outcome('PUT', '/admin/providers/openai/credential', {})).toBe('422 invalid_input');
    // The path is matched whatever its case and with or without a final slash, so each spelling is tried.
    for (const path of ['/admin/providers/openai/credential', '/ADMIN/Providers/OpenAI/CREDENTIAL', '/admin/providers/openai/credential/']) {
      const malformed = await admin.request('PUT', path, undefined, { 'content-type': 'application/json' }, new TextEncoder().encode(`{"apiKey":${OTHER_KEY}`));
      const text = await malformed.text();
      responses += text;
      expect([400, 404]).toContain(malformed.status);
      expect(text).not.toContain('canary');
    }
    expect((await api.database.query('select 1 from provider_credentials')).rowCount).toBe(0);
  });

  it('stores a credential encrypted, shows only its fingerprint, and puts it into use at once', async () => {
    const { status, view } = await call('PUT', '/admin/providers/openai/credential', { apiKey: FIRST_KEY });
    expect(status).toBe(200);
    const openai = view.providers.find((entry) => entry.id === 'openai');
    expect(openai?.credential).toMatchObject({ source: 'stored', environmentPresent: false, problem: null });
    expect(openai?.credential.stored).toMatchObject({ fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/) as unknown, setBy: adminId });
    expect(Date.parse(openai?.credential.stored?.setAt ?? '')).toBeGreaterThan(Date.now() - 60_000);
    expect(FIRST_KEY).not.toContain(openai?.credential.stored?.fingerprint ?? 'none');
    expect(registry.apiKey('openai')).toBe(FIRST_KEY);
    // The other provider is untouched.
    expect(registry.apiKey('anthropic')).toBe(TEST_API_KEY);

    const { rows } = await api.database.query<{ ciphertext: Buffer; nonce: Buffer; authTag: Buffer; keyVersion: number }>(
      `select ciphertext, nonce, auth_tag as "authTag", key_version as "keyVersion" from provider_credentials where provider_id = 'openai' and revoked_at is null`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.nonce).toHaveLength(12);
    expect(rows[0]?.authTag).toHaveLength(16);
    expect(rows[0]?.ciphertext).toHaveLength(Buffer.byteLength(FIRST_KEY));
    expect(rows[0]?.ciphertext.toString('latin1')).not.toContain('canary');
    expect(await audited('provider_credential_stored')).toEqual([{ target: 'openai', detail: { fingerprint: openai?.credential.stored?.fingerprint }, actor: adminId }]);
  });

  it('tests the connection at the fixed address with the credential in effect, and records only a code', async () => {
    provider.seen.length = 0;
    const tested = await call('POST', '/admin/providers/openai/test');
    expect(tested.status).toBe(200);
    expect(provider.seen).toHaveLength(1);
    expect(provider.seen[0]).toMatchObject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${FIRST_KEY}` } });
    expect(provider.seen[0]?.headers['x-api-key']).toBeUndefined();
    const openai = tested.view.providers.find((entry) => entry.id === 'openai');
    expect(openai?.lastTest?.result).toBe('ok');
    expect(openai?.discovery).toBeNull();

    // Anthropic: its own header and version, and the key from the environment.
    provider.seen.length = 0;
    const anthropic = (await call('POST', '/admin/providers/anthropic/test')).view.providers.find((entry) => entry.id === 'anthropic');
    expect(provider.seen[0]).toMatchObject({ method: 'GET', url: '/v1/models?limit=1000', headers: { 'x-api-key': TEST_API_KEY, 'anthropic-version': '2023-06-01' } });
    expect(provider.seen[0]?.headers.authorization).toBeUndefined();
    expect(anthropic?.lastTest?.result).toBe('ok');
    expect((await audited('provider_connection_tested')).map((row) => [row.target, row.detail])).toEqual([
      ['openai', { result: 'ok', source: 'stored' }],
      ['anthropic', { result: 'ok', source: 'environment' }],
    ]);
  });

  it('discovers which catalog models the key can see, lists other ids for information, and adds nothing to the catalog', async () => {
    const catalogBefore = await admin.json<{ models: Array<{ id: string }> }>('GET', '/admin/catalog');
    const openai = (await call('POST', '/admin/providers/openai/discover')).view.providers.find((entry) => entry.id === 'openai');
    expect(openai?.discovery).toMatchObject({ visible: ['gpt-5.6-sol'], unknown: ['gpt-not-in-catalog', 'claude-sonnet-5-5'], truncated: false });
    expect(openai?.models.map((model) => model.id)).toEqual(['gpt-5.6-sol', 'gpt-5.4-mini']);
    expect(openai?.lastTest?.result).toBe('ok');
    const catalogAfter = await admin.json<{ models: Array<{ id: string }> }>('GET', '/admin/catalog');
    expect(catalogAfter.models.map((model) => model.id)).toEqual(catalogBefore.models.map((model) => model.id));
    expect(catalogAfter.models.map((model) => model.id)).not.toContain('gpt-not-in-catalog');
    expect((await audited('provider_models_discovered')).map((row) => row.detail)).toEqual([{ result: 'ok', source: 'stored', catalogModelsVisible: 1, otherModels: 2 }]);
  });

  it('maps every other answer to a code, follows no redirect, and passes on nothing the provider said', async () => {
    const result = async (behaviour: Behaviour): Promise<string | undefined> => {
      provider.behaviour = behaviour;
      const { view } = await call('POST', '/admin/providers/openai/test');
      return view.providers.find((entry) => entry.id === 'openai')?.lastTest?.result;
    };
    try {
      expect(await result('unauthorized')).toBe('unauthorized');
      expect(await result('error')).toBe('unexpected');
      expect(await result('garbage')).toBe('unexpected');
      expect(await result('oversize')).toBe('unexpected');
      elsewhere.seen.length = 0;
      expect(await result('redirect')).toBe('unreachable');
      // The redirect target was never contacted, so the credential went nowhere new.
      expect(elsewhere.seen).toEqual([]);
    } finally {
      provider.behaviour = 'models';
    }
    // A failed discovery keeps what the last successful one found and records the failure.
    provider.behaviour = 'unauthorized';
    const openai = (await call('POST', '/admin/providers/openai/discover')).view.providers.find((entry) => entry.id === 'openai');
    provider.behaviour = 'models';
    expect(openai?.lastTest?.result).toBe('unauthorized');
    expect(openai?.discovery?.visible).toEqual(['gpt-5.6-sol']);
    expect(responses).not.toContain(PROVIDER_TEXT);
    expect(api.logs.join('\n')).not.toContain(PROVIDER_TEXT);
  });

  it('replaces a credential: a new fingerprint, the old value destroyed, and what was tested forgotten', async () => {
    const before = (await statusOf('openai')).credential.stored?.fingerprint;
    const { view } = await call('PUT', '/admin/providers/openai/credential', { apiKey: SECOND_KEY });
    const openai = view.providers.find((entry) => entry.id === 'openai');
    expect(openai?.credential.stored?.fingerprint).toMatch(/^[0-9a-f]{8}$/);
    expect(openai?.credential.stored?.fingerprint).not.toBe(before);
    expect(openai?.lastTest).toBeNull();
    expect(openai?.discovery).toBeNull();
    expect(registry.apiKey('openai')).toBe(SECOND_KEY);

    const { rows } = await api.database.query<{ revoked: boolean; kept: boolean; fingerprint: string; revokedBy: string | null }>(
      `select revoked_at is not null as revoked, ciphertext is not null or nonce is not null or auth_tag is not null as kept, fingerprint, revoked_by as "revokedBy"
       from provider_credentials where provider_id = 'openai' order by id`,
    );
    expect(rows).toEqual([
      { revoked: true, kept: false, fingerprint: before, revokedBy: adminId },
      { revoked: false, kept: true, fingerprint: openai?.credential.stored?.fingerprint, revokedBy: null },
    ]);
    expect((await audited('provider_credential_replaced')).map((row) => row.detail)).toEqual([
      { fingerprint: openai?.credential.stored?.fingerprint, previousFingerprint: before },
    ]);
    // The request that follows carries the new value.
    provider.seen.length = 0;
    await call('POST', '/admin/providers/openai/test');
    expect(provider.seen[0]?.headers.authorization).toBe(`Bearer ${SECOND_KEY}`);
  });

  it('does not decrypt a row copied to another provider or altered in place, and says so by name only', async () => {
    await api.database.query(
      `insert into provider_credentials (provider_id, key_version, ciphertext, nonce, auth_tag, fingerprint)
       select 'anthropic', key_version, ciphertext, nonce, auth_tag, fingerprint from provider_credentials where provider_id = 'openai' and revoked_at is null`,
    );
    await registry.reload();
    const copied = await statusOf('anthropic');
    // Fail closed: a stored credential that cannot be read leaves the provider with no key. The
    // environment key is there and is not used in its place.
    expect(copied.credential).toMatchObject({ source: 'none', environmentPresent: true, stored: null, problem: 'undecryptable' });
    expect(registry.apiKey('anthropic')).toBeUndefined();
    expect(registry.credential('anthropic')).toBeUndefined();
    expect(await outcome('POST', '/admin/providers/anthropic/test')).toBe('409 provider_has_no_credential');
    const agents = await admin.json<Array<{ models: Array<{ provider: string; available: boolean }> }>>('GET', '/agents');
    const anthropicModels = agents.flatMap((agent) => agent.models).filter((model) => model.provider === 'Anthropic');
    expect(anthropicModels.length).toBeGreaterThan(0);
    expect(anthropicModels.every((model) => !model.available)).toBe(true);
    expect(registry.apiKey('openai')).toBe(SECOND_KEY);
    // Revoking the unreadable credential is the administrator's way back to the environment key.
    await call('DELETE', '/admin/providers/anthropic/credential');
    expect((await statusOf('anthropic')).credential).toMatchObject({ source: 'environment', stored: null, problem: null });
    expect(registry.apiKey('anthropic')).toBe(TEST_API_KEY);

    for (const column of ['ciphertext', 'nonce', 'auth_tag']) {
      await api.database.query(`update provider_credentials set ${column} = set_byte(${column}, 0, get_byte(${column}, 0) # 1) where provider_id = 'openai' and revoked_at is null`);
      await registry.reload();
      expect((await statusOf('openai')).credential).toMatchObject({ source: 'none', stored: null, problem: 'undecryptable' });
      expect(registry.apiKey('openai')).toBeUndefined();
      expect(await outcome('POST', '/admin/providers/openai/test')).toBe('409 provider_has_no_credential');
      await api.database.query(`update provider_credentials set ${column} = set_byte(${column}, 0, get_byte(${column}, 0) # 1) where provider_id = 'openai' and revoked_at is null`);
    }
    await registry.reload();
    expect((await statusOf('openai')).credential).toMatchObject({ source: 'stored', problem: null });
    expect(registry.apiKey('openai')).toBe(SECOND_KEY);
    expect((await statusOf('anthropic')).credential).toMatchObject({ source: 'environment', problem: null });
  });

  it('gives no key for a disabled provider and gives it back when enabled', async () => {
    const disabled = (await call('PUT', '/admin/providers/anthropic', { enabled: false })).view.providers.find((entry) => entry.id === 'anthropic');
    expect(disabled).toMatchObject({ state: 'disabled', credential: { source: 'none', environmentPresent: true } });
    expect(registry.enabled('anthropic')).toBe(false);
    expect(registry.apiKey('anthropic')).toBeUndefined();
    expect(registry.apiKey('openai')).toBe(SECOND_KEY);
    // Its key can still be tested before it is switched on again.
    expect(await outcome('POST', '/admin/providers/anthropic/test')).toBe('200');
    const enabled = (await call('PUT', '/admin/providers/anthropic', { enabled: true })).view.providers.find((entry) => entry.id === 'anthropic');
    expect(enabled).toMatchObject({ state: 'enabled', credential: { source: 'environment' } });
    expect(registry.apiKey('anthropic')).toBe(TEST_API_KEY);
    expect((await audited('provider_disabled')).map((row) => row.target)).toEqual(['anthropic']);
    expect((await audited('provider_enabled')).map((row) => row.target)).toEqual(['anthropic']);
  });

  it('removes a provider with its stored credential, uses no key for it, and adds it back disabled', async () => {
    const removed = (await call('DELETE', '/admin/providers/openai')).view.providers.find((entry) => entry.id === 'openai');
    expect(removed).toMatchObject({ state: 'removed', credential: { source: 'none', stored: null }, lastTest: null });
    expect(registry.enabled('openai')).toBe(false);
    expect(registry.apiKey('openai')).toBeUndefined();
    expect((await api.database.query(`select 1 from provider_credentials where provider_id = 'openai' and (revoked_at is null or ciphertext is not null)`)).rowCount).toBe(0);
    expect((await audited('provider_removed')).map((row) => [row.target, row.detail])).toEqual([['openai', { storedCredentialRevoked: true }]]);

    expect(await outcome('DELETE', '/admin/providers/openai')).toBe('409 provider_removed');
    expect(await outcome('PUT', '/admin/providers/openai', { enabled: true })).toBe('409 provider_removed');
    expect(await outcome('PUT', '/admin/providers/openai/credential', { apiKey: OTHER_KEY })).toBe('409 provider_removed');
    expect(await outcome('POST', '/admin/providers/openai/test')).toBe('409 provider_has_no_credential');

    // A removed provider with an environment key has no key either.
    await call('DELETE', '/admin/providers/anthropic');
    expect(registry.apiKey('anthropic')).toBeUndefined();
    expect((await statusOf('anthropic')).credential).toMatchObject({ source: 'none', environmentPresent: true });
    const added = (await call('POST', '/admin/providers/anthropic/add')).view.providers.find((entry) => entry.id === 'anthropic');
    expect(added).toMatchObject({ state: 'disabled', credential: { source: 'none' } });
    expect(registry.apiKey('anthropic')).toBeUndefined();
    expect(await outcome('POST', '/admin/providers/anthropic/add')).toBe('409 provider_already_added');
    await call('PUT', '/admin/providers/anthropic', { enabled: true });
    expect(registry.apiKey('anthropic')).toBe(TEST_API_KEY);

    await call('POST', '/admin/providers/openai/add');
    await call('PUT', '/admin/providers/openai', { enabled: true });
    expect((await statusOf('openai')).credential).toMatchObject({ source: 'none', stored: null });
    expect((await audited('provider_added')).map((row) => row.target)).toEqual(['anthropic', 'openai']);
  });

  it('revokes a stored credential: back to the environment key where the host has one, otherwise none', async () => {
    await call('PUT', '/admin/providers/anthropic/credential', { apiKey: FIRST_KEY });
    await call('PUT', '/admin/providers/openai/credential', { apiKey: SECOND_KEY });
    expect(registry.apiKey('anthropic')).toBe(FIRST_KEY);
    const print = (await statusOf('anthropic')).credential.stored?.fingerprint;

    const anthropic = (await call('DELETE', '/admin/providers/anthropic/credential')).view.providers.find((entry) => entry.id === 'anthropic');
    expect(anthropic?.credential).toMatchObject({ source: 'environment', stored: null, problem: null });
    expect(registry.apiKey('anthropic')).toBe(TEST_API_KEY);
    const openai = (await call('DELETE', '/admin/providers/openai/credential')).view.providers.find((entry) => entry.id === 'openai');
    expect(openai?.credential).toMatchObject({ source: 'none', stored: null });
    expect(registry.apiKey('openai')).toBeUndefined();

    expect(await outcome('DELETE', '/admin/providers/openai/credential')).toBe('404 no_stored_credential');
    expect((await api.database.query('select 1 from provider_credentials where revoked_at is null or ciphertext is not null')).rowCount).toBe(0);
    expect((await audited('provider_credential_revoked')).map((row) => [row.target, row.detail])).toContainEqual(['anthropic', { fingerprint: print }]);
  });

  it('stops the turns running on a key before the key that replaces it takes effect, and leaves other providers alone', async () => {
    await call('PUT', '/admin/providers/anthropic/credential', { apiKey: FIRST_KEY });
    const turnOf = async (chatId: string): Promise<unknown> =>
      (await api.database.query('select status, error_code as code from turns where chat_id = $1', [chatId])).rows[0];
    const hold = async (): Promise<{ chatId: string; keyWhenStopped: () => unknown }> => {
      runner.holding = 0;
      const chat = await user.createChat();
      await user.send(chat.id, 'hold');
      await until(() => runner.holding === 1);
      const run = runner.runs.at(-1);
      expect(run?.apiKey).toBe(FIRST_KEY);
      let seen: unknown = 'not stopped';
      run?.abortSignal.addEventListener('abort', () => {
        seen = registry.apiKey('anthropic');
      });
      return { chatId: chat.id, keyWhenStopped: () => seen };
    };

    const first = await hold();
    // Another provider's key changing is none of this turn's business.
    await call('PUT', '/admin/providers/openai/credential', { apiKey: OTHER_KEY });
    expect(await turnOf(first.chatId)).toEqual({ status: 'running', code: null });

    await call('PUT', '/admin/providers/anthropic/credential', { apiKey: SECOND_KEY });
    // By the time the change is answered the turn is over (the runner takes a sandbox's credential away
    // when its run ends), and while it was being stopped no key at all was in effect: not the old one, not yet the new one.
    expect(await turnOf(first.chatId)).toEqual({ status: 'cancelled', code: 'provider_key_withdrawn' });
    expect(first.keyWhenStopped()).toBeUndefined();
    expect(registry.apiKey('anthropic')).toBe(SECOND_KEY);

    // The same when the key is revoked, the provider is switched off, or it is removed.
    await call('PUT', '/admin/providers/anthropic/credential', { apiKey: FIRST_KEY });
    const second = await hold();
    await call('DELETE', '/admin/providers/anthropic/credential');
    expect(await turnOf(second.chatId)).toEqual({ status: 'cancelled', code: 'provider_key_withdrawn' });
    expect(second.keyWhenStopped()).toBeUndefined();
    expect(registry.apiKey('anthropic')).toBe(TEST_API_KEY);

    await call('PUT', '/admin/providers/anthropic/credential', { apiKey: FIRST_KEY });
    const third = await hold();
    await call('PUT', '/admin/providers/anthropic', { enabled: false });
    expect(await turnOf(third.chatId)).toEqual({ status: 'cancelled', code: 'provider_key_withdrawn' });
    await call('PUT', '/admin/providers/anthropic', { enabled: true });
    await call('DELETE', '/admin/providers/anthropic/credential');
    await call('DELETE', '/admin/providers/openai/credential');
    runner.holding = 0;
  });

  it('withdraws every key when the stored state cannot be read, instead of going on with a copy that may be out of date', async () => {
    expect(registry.apiKey('anthropic')).toBe(TEST_API_KEY);
    await api.database.query('alter table provider_configs rename to provider_configs_away');
    registry.retryMs = 200;
    try {
      await expect(registry.reload()).rejects.toThrow();
      await expect(registry.reload()).rejects.toThrow();
      expect(registry.apiKey('anthropic')).toBeUndefined();
      expect(registry.apiKey('openai')).toBeUndefined();
    } finally {
      await api.database.query('alter table provider_configs_away rename to provider_configs');
    }
    // Nobody asks again: once the state can be read, the registry finds out by itself.
    await until(() => registry.apiKey('anthropic') === TEST_API_KEY);
  });

  it('limits how often one administrator can make the API call a provider', async () => {
    api.app.get(RateLimiter).forget(`provider-probe:${adminId}`);
    provider.seen.length = 0;
    for (let attempt = 0; attempt < 10; attempt += 1) expect(await outcome('POST', '/admin/providers/anthropic/test')).toBe('200');
    expect(await outcome('POST', '/admin/providers/anthropic/test')).toBe('429 rate_limited');
    expect(await outcome('POST', '/admin/providers/anthropic/discover')).toBe('429 rate_limited');
    expect(provider.seen).toHaveLength(10);
  });

  it('wired to the real providers, refuses a synthetic value and sends a synthetic key nowhere', async () => {
    const live = await startApi(config, new ScriptedRunner());
    try {
      const liveAdmin = await signInAdmin(live.url);
      const stored = await liveAdmin.request('PUT', '/admin/providers/openai/credential', { apiKey: OTHER_KEY });
      const text = await stored.text();
      responses += text;
      expect(`${stored.status} ${(JSON.parse(text) as { code: string }).code}`).toBe('422 credential_not_accepted');
      // The environment key of the test configuration is synthetic too: testing it is refused before any request.
      const tested = await liveAdmin.request('POST', '/admin/providers/anthropic/test');
      const testedText = await tested.text();
      responses += testedText;
      expect(`${tested.status} ${(JSON.parse(testedText) as { code: string }).code}`).toBe('409 destination_refused');
      expect((await api.database.query('select 1 from provider_credentials where revoked_at is null')).rowCount).toBe(0);
      responses += live.logs.join('\n');
    } finally {
      await live.close();
    }
  });

  it('without the host key, or with another one, a provider with a stored credential has no key at all, and one without still runs on the environment key', async () => {
    await call('PUT', '/admin/providers/anthropic/credential', { apiKey: FIRST_KEY });

    const keyless = await startApi(testConfig({ CREDENTIAL_MASTER_KEY: '', RATE_LIMIT_ADMIN_REQUESTS_PER_MINUTE: '100000' }), new ScriptedRunner(), 0, destinations);
    try {
      const keylessAdmin = await signInAdmin(keyless.url);
      const view = await keylessAdmin.json<ProvidersView>('GET', '/admin/providers');
      responses += JSON.stringify(view);
      expect(view.storageAvailable).toBe(false);
      expect(view.providers.find((entry) => entry.id === 'anthropic')?.credential).toMatchObject({ source: 'none', environmentPresent: true, stored: null, problem: 'master_key_missing' });
      expect(keyless.app.get(ProviderRegistry).apiKey('anthropic')).toBeUndefined();
      const refused = await keylessAdmin.request('PUT', '/admin/providers/openai/credential', { apiKey: OTHER_KEY });
      const text = await refused.text();
      responses += text;
      expect(`${refused.status} ${(JSON.parse(text) as { code: string }).code}`).toBe('503 credential_storage_unavailable');
      expect((await api.database.query(`select 1 from provider_credentials where provider_id = 'openai' and revoked_at is null`)).rowCount).toBe(0);
      responses += keyless.logs.join('\n');
    } finally {
      await keyless.close();
    }

    const otherKey = Buffer.from('canary-other-key-0123456789abcde', 'utf8').toString('base64');
    const rekeyed = await startApi(testConfig({ CREDENTIAL_MASTER_KEY: otherKey, RATE_LIMIT_ADMIN_REQUESTS_PER_MINUTE: '100000' }), new ScriptedRunner(), 0, destinations);
    try {
      const view = await (await signInAdmin(rekeyed.url)).json<ProvidersView>('GET', '/admin/providers');
      responses += JSON.stringify(view);
      expect(view.providers.find((entry) => entry.id === 'anthropic')?.credential).toMatchObject({ source: 'none', environmentPresent: true, stored: null, problem: 'undecryptable' });
      expect(rekeyed.app.get(ProviderRegistry).apiKey('anthropic')).toBeUndefined();
      responses += rekeyed.logs.join('\n');
    } finally {
      await rekeyed.close();
    }
    // The first application still reads it with the right key.
    expect(registry.apiKey('anthropic')).toBe(FIRST_KEY);
  });

  it('moves stored credentials to a new host key, all or none, and the old key then reads nothing', async () => {
    await call('PUT', '/admin/providers/anthropic/credential', { apiKey: FIRST_KEY });
    await call('PUT', '/admin/providers/openai/credential', { apiKey: SECOND_KEY });
    const config = testConfig();
    const current = config.credentialMasterKey;
    if (current === undefined) throw new Error('the test configuration has a master key');
    const nextText = Buffer.from('canary-next-key-0123456789abcdef', 'utf8').toString('base64');
    const next = Buffer.from(nextText, 'base64');
    const wrong = Buffer.from('canary-wrong-key-123456789abcdef', 'utf8');
    const stored = async (): Promise<string> =>
      JSON.stringify((await api.database.query(`select id, encode(ciphertext, 'hex') as c, encode(nonce, 'hex') as n, fingerprint from provider_credentials where revoked_at is null order by id`)).rows);
    const before = await stored();

    // A key that reads nothing stops the run before anything is written.
    await expect(api.database.transaction((client) => rekeyCredentials(client, wrong, next))).rejects.toBeInstanceOf(RekeyUnreadableError);
    expect(await stored()).toBe(before);

    // One unreadable row among readable ones: none is moved.
    await api.database.query(`update provider_credentials set auth_tag = set_byte(auth_tag, 0, get_byte(auth_tag, 0) # 1) where provider_id = 'openai' and revoked_at is null`);
    const failure = await api.database.transaction((client) => rekeyCredentials(client, current, next)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RekeyUnreadableError);
    expect((failure as Error).message).not.toContain(SECOND_KEY);
    await api.database.query(`update provider_credentials set auth_tag = set_byte(auth_tag, 0, get_byte(auth_tag, 0) # 1) where provider_id = 'openai' and revoked_at is null`);
    expect(await stored()).toBe(before);

    expect(await api.database.transaction((client) => rekeyCredentials(client, current, next))).toEqual({ rekeyed: 2, alreadyCurrent: 0 });
    expect(await api.database.transaction((client) => rekeyCredentials(client, current, next))).toEqual({ rekeyed: 0, alreadyCurrent: 2 });
    expect(await stored()).not.toBe(before);

    // The application on the old key now has no key for either provider; on the new key it has both.
    await registry.reload();
    expect(registry.apiKey('anthropic')).toBeUndefined();
    expect(registry.apiKey('openai')).toBeUndefined();
    const rekeyed = await startApi(testConfig({ CREDENTIAL_MASTER_KEY: nextText, RATE_LIMIT_ADMIN_REQUESTS_PER_MINUTE: '100000' }), new ScriptedRunner(), 0, destinations);
    try {
      expect(rekeyed.app.get(ProviderRegistry).apiKey('anthropic')).toBe(FIRST_KEY);
      expect(rekeyed.app.get(ProviderRegistry).apiKey('openai')).toBe(SECOND_KEY);
      const view = await (await signInAdmin(rekeyed.url)).json<ProvidersView>('GET', '/admin/providers');
      responses += JSON.stringify(view);
      expect(view.providers.map((entry) => entry.credential.problem)).toEqual(view.providers.map(() => null));
      responses += rekeyed.logs.join('\n');
    } finally {
      await rekeyed.close();
    }
    // Back, so the tests that follow read what they stored.
    expect(await api.database.transaction((client) => rekeyCredentials(client, next, current))).toEqual({ rekeyed: 2, alreadyCurrent: 0 });
    await registry.reload();
    expect(registry.apiKey('anthropic')).toBe(FIRST_KEY);
  });

  it('never put a stored credential into a response, a log line, an audit record, a readable column or Redis', async () => {
    const audit = JSON.stringify((await api.database.query('select action, target, detail from audit_log')).rows);
    const tables = JSON.stringify([
      (await api.database.query('select provider_configs::text as row from provider_configs')).rows,
      (await api.database.query('select provider_credentials::text as row from provider_credentials')).rows,
      (await api.database.query('select settings::text as row from settings')).rows,
    ]);
    const everything = [responses, api.logs.join('\n'), audit, tables, await dumpRedis(config), JSON.stringify(await admin.json('GET', '/admin/audit'))].join('\n');
    expect(everything.length).toBeGreaterThan(1000);
    for (const value of [FIRST_KEY, SECOND_KEY, OTHER_KEY]) {
      for (const form of [value, Buffer.from(value).toString('hex'), Buffer.from(value).toString('base64'), value.slice(0, 24), value.slice(-12)]) {
        expect(everything.includes(form)).toBe(false);
      }
    }
    // The audit trail names what happened to each credential, and who did it.
    expect(audit).toContain('provider_credential_stored');
    expect(audit).toContain('provider_credential_replaced');
    expect(audit).toContain('provider_credential_revoked');
  });
});
