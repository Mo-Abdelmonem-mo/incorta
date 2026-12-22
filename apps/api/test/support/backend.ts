import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test, type TestingModuleBuilder } from '@nestjs/testing';
import type { UIMessageChunk } from 'ai';
import pg from 'pg';
import { createClient } from 'redis';
import { AppModule } from '../../src/app.module.js';
import { configureHttp } from '../../src/app-setup.js';
import { APP_CONFIG, type AppConfig, loadAppConfig } from '../../src/config/app-config.js';
import { Database } from '../../src/database/database.js';
import { AGENT_RUNNER, type AgentRunner } from '../../src/turns/agent-runner.js';
import { PROVIDER_DESTINATIONS, type ProviderDestinations } from '../../src/turns/provider-destination.js';
import './env.js';

/**
 * Tests never touch the development database, its Redis keys or its saved workspaces. Runs with
 * a different `TEST_SHARD` (a number) do not touch each other's either, so they can go side by side.
 */
const TEST_SHARD = /^[1-9]$/.exec(process.env['TEST_SHARD'] ?? '')?.[0];
const TEST_DATABASE = TEST_SHARD === undefined ? 'incorta_test' : `incorta_test_${TEST_SHARD}`;
const TEST_REDIS_PREFIX = TEST_SHARD === undefined ? 'incorta-test:' : `incorta-test-${TEST_SHARD}:`;
const TEST_BUCKET = TEST_SHARD === undefined ? 'incorta-test' : `incorta-test-${TEST_SHARD}`;

/** A synthetic credential: tests must be able to prove it never leaves the backend. The prefix marks it as one. */
export const TEST_API_KEY = 'canary-backend-test-key-0123456789';

export function testConfig(overrides: Partial<NodeJS.ProcessEnv> = {}): AppConfig {
  return loadAppConfig({
    ...process.env,
    POSTGRES_DB: TEST_DATABASE,
    REDIS_KEY_PREFIX: TEST_REDIS_PREFIX,
    ANTHROPIC_API_KEY: TEST_API_KEY,
    OPENAI_API_KEY: '',
    // A synthetic key for encrypting stored provider credentials, whatever the host's own one is.
    CREDENTIAL_MASTER_KEY: Buffer.from('canary-master-key-0123456789abcd', 'utf8').toString('base64'),
    ANTHROPIC_SPEND_LIMIT_USD: '500',
    OPENAI_SPEND_LIMIT_USD: '0',
    TURN_RESERVATION_USD: '0.5',
    MAX_TURN_SECONDS: '600',
    MAX_ACTIVE_TURNS: '4',
    MAX_ACTIVE_TURNS_PER_USER: '4',
    // Sandboxes made ahead of time would outlive the test that caused them; the pool has its own tests.
    WARM_SANDBOXES: '0',
    // Every test is a new visitor from the same address; the limits have their own tests.
    RATE_LIMIT_TURNS_PER_MINUTE: '100000',
    RATE_LIMIT_SIGN_INS_PER_QUARTER_HOUR: '100000',
    // Any free port: the development application may be holding the usual one.
    PREVIEW_GATEWAY_PORT: '0',
    // Saved workspaces of tests stay apart from the development application's.
    OBJECT_STORE_BUCKET: TEST_BUCKET,
    ...overrides,
  });
}

/** Creates the test database if needed and empties every table in it. */
export async function resetTestData(config: AppConfig): Promise<void> {
  const admin = new pg.Client({ connectionString: config.databaseUrl.replace(/\/[^/]+$/, '/postgres') });
  await admin.connect();
  try {
    const exists = await admin.query('select 1 from pg_database where datname = $1', [TEST_DATABASE]);
    if (exists.rowCount === 0) await admin.query(`create database ${TEST_DATABASE}`);
  } finally {
    await admin.end();
  }
  const database = new Database(config);
  try {
    await database.migrate();
    await database.query('truncate users, auth_sessions, chats, messages, turns, warm_sandboxes, skills, skill_versions, provider_configs, provider_credentials, workspace_snapshots, snapshot_removals cascade');
    // What an earlier test file changed in the control center must not decide how this one runs.
    await database.query('delete from settings');
  } finally {
    await database.close();
  }
  const redis = createClient({ url: config.redisUrl });
  await redis.connect();
  try {
    for await (const keys of redis.scanIterator({ MATCH: `${TEST_REDIS_PREFIX}*` })) {
      if (keys.length > 0) await redis.del(keys);
    }
  } finally {
    redis.destroy();
  }
}

/** Everything stored in Redis under the test prefix, as one string. */
export async function dumpTestRedis(config: AppConfig): Promise<string> {
  const redis = createClient({ url: config.redisUrl });
  await redis.connect();
  try {
    let dump = '';
    for await (const keys of redis.scanIterator({ MATCH: `${TEST_REDIS_PREFIX}*` })) {
      for (const key of keys) dump += JSON.stringify(await redis.xRange(key, '-', '+'));
    }
    return dump;
  } finally {
    redis.destroy();
  }
}

export interface TestApi {
  app: INestApplication;
  url: string;
  database: Database;
  /** Every line the application logged, at any level. */
  logs: string[];
  close(): Promise<void>;
}

/** Starts the real application on a free port, with the given agent runner in place of the harness. */
export async function startApi(
  config: AppConfig,
  runner: AgentRunner,
  port = 0,
  destinations: ProviderDestinations = { mode: 'live' },
  /** Further stand-ins a test file needs, applied after the ones every test gets. */
  override: (builder: TestingModuleBuilder) => TestingModuleBuilder = (builder) => builder,
): Promise<TestApi> {
  const moduleRef = await override(
    Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue(config)
      .overrideProvider(PROVIDER_DESTINATIONS)
      .useValue(destinations)
      .overrideProvider(AGENT_RUNNER)
      .useValue(runner),
  ).compile();
  const app = moduleRef.createNestApplication();
  const logs: string[] = [];
  const capture = (...parts: unknown[]): void => {
    logs.push(parts.map((part) => (part instanceof Error ? `${part.message} ${part.stack ?? ''}` : String(part))).join(' '));
  };
  app.useLogger({ log: capture, error: capture, warn: capture, debug: capture, verbose: capture, fatal: capture });
  configureHttp(app);
  await app.get(Database).migrate();
  await app.listen(port, '127.0.0.1');
  return {
    app,
    url: await app.getUrl(),
    database: app.get(Database),
    logs,
    close: () => app.close(),
  };
}

/**
 * Every route the running application answers, read from the server itself, so that a route added
 * later is covered by a test that goes through them all. `value` gives what stands in for each parameter.
 */
export function routesOf(api: TestApi, value: (parameter: string) => string): Array<{ method: string; path: string }> {
  const server = api.app.getHttpAdapter().getInstance() as { router: { stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }> } };
  return server.router.stack.flatMap(({ route }) =>
    route === undefined ? [] : Object.keys(route.methods).map((method) => ({ method: method.toUpperCase(), path: route.path.replace(/^\/api/, '').replace(/:(\w+)/g, (_, name: string) => value(name)) })),
  );
}

/** A browser stand-in: keeps the session cookie and speaks JSON. */
export class TestUser {
  private cookie = '';

  constructor(private readonly baseUrl: string) {}

  /**
   * A new regular user with a session, written straight into the test database: the account
   * has no usable password, so nothing can sign in to it. Signing in itself, and the accounts
   * an administrator creates, have their own tests.
   */
  static async signIn(baseUrl: string): Promise<TestUser> {
    const user = new TestUser(baseUrl);
    const token = randomBytes(32).toString('base64url');
    const client = new pg.Client({ connectionString: testConfig().databaseUrl });
    await client.connect();
    try {
      const created = await client.query<{ id: string }>(
        `insert into users (role, email, password_hash) values ('user', $1, 'no-password') returning id`,
        [`user-${randomUUID()}@example.test`],
      );
      await client.query(`insert into auth_sessions (token_hash, user_id, expires_at) values ($1, $2, now() + interval '12 hours')`, [
        createHash('sha256').update(token).digest(),
        created.rows[0]?.id,
      ]);
    } finally {
      await client.end();
    }
    user.cookie = `incorta_session=${token}`;
    return user;
  }

  /**
   * Signs in to an account that has a password. Returns undefined when the sign-in is refused.
   *
   * A password an administrator handed out must be replaced before anything else is possible. That
   * is taken as done here, straight in the test database, so that a test about something else can
   * use the password it was given. The rule itself has its own tests, which do not sign in this way.
   */
  static async signInAs(baseUrl: string, email: string, password: string): Promise<TestUser | undefined> {
    const user = new TestUser(baseUrl);
    const response = await fetch(`${baseUrl}/api/session/sign-in`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    if (!response.ok) return undefined;
    user.cookie = (response.headers.getSetCookie()[0] ?? '').split(';')[0] ?? '';
    const { userId, mustChangePassword } = (await response.json()) as { userId: string; mustChangePassword?: true };
    if (mustChangePassword === true) {
      const client = new pg.Client({ connectionString: testConfig().databaseUrl });
      await client.connect();
      try {
        await client.query('update users set password_change_required = false where id = $1', [userId]);
      } finally {
        await client.end();
      }
    }
    return user;
  }

  /** `body` is sent as JSON; `bytes` is sent as it is. */
  request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, bytes?: Uint8Array): Promise<Response> {
    return fetch(`${this.baseUrl}/api${path}`, {
      method,
      headers: { cookie: this.cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(bytes === undefined ? {} : { body: bytes }),
    });
  }

  async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.request(method, path, body);
    if (!response.ok) throw new Error(`${method} ${path} returned ${response.status}: ${await response.text()}`);
    return (await response.json()) as T;
  }

  async createChat(agentId = 'claude-code', modelId = 'claude-sonnet-5-5'): Promise<{ id: string }> {
    return this.json('POST', '/chats', { agentId, modelId });
  }

  /** Sends a message and returns the still-open event stream. */
  send(chatId: string, text: string, id: string = crypto.randomUUID()): Promise<Response> {
    return this.request('POST', `/chats/${chatId}/turns`, { message: { id, text } });
  }
}

/** Reads a UI message stream to its end and returns the chunks in order. */
export async function readStream(response: Response): Promise<UIMessageChunk[]> {
  const chunks: UIMessageChunk[] = [];
  const text = await response.text();
  for (const line of text.split('\n\n')) {
    // Comment lines keep the connection moving and carry nothing.
    if (line.startsWith(':')) continue;
    const data = line.replace(/^data: /, '').trim();
    if (data !== '' && data !== '[DONE]') chunks.push(JSON.parse(data) as UIMessageChunk);
  }
  return chunks;
}

export const textOf = (chunks: ReadonlyArray<UIMessageChunk>): string =>
  chunks.map((chunk) => (chunk.type === 'text-delta' ? chunk.delta : '')).join('');

/** Polls until the condition holds. Fails the test instead of hanging when it never does. */
export async function until(condition: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('Condition was not met in time.');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
