/**
 * The API as a target for security testing: the real application, with nothing in it worth
 * taking and nothing it could spend.
 *
 *   - its own database (`incorta_secqa`) and Redis key prefix, holding synthetic data only;
 *   - no provider credential, whatever `.env` or the shell contains;
 *   - both spending limits at zero and no warm sandboxes, so no turn can start and no sandbox
 *     is created;
 *   - its own port (3101), on loopback only.
 *
 * One administrator is created so that the authenticated surface can be tested. Its password is
 * generated here and written to an untracked local folder; it is never printed.
 *
 * Run with `pnpm --filter @incorta/api security-qa-server`; it stops on Ctrl+C. Starting it
 * authorises nothing: a scan is started separately, by the operator.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { Sessions } from '../src/auth/principal.js';
import { loadAppConfig } from '../src/config/app-config.js';
import { Database } from '../src/database/database.js';

const DATABASE = 'incorta_secqa';
const ADMIN_EMAIL = 'secqa-admin@example.test';

try {
  process.loadEnvFile(fileURLToPath(new URL('../../../.env', import.meta.url)));
} catch {
  // The variables were provided directly.
}
// Set, not removed: the application reads `.env` again when it starts, and a variable that is
// already set, even to nothing, is left alone.
Object.assign(process.env, {
  ANTHROPIC_API_KEY: '',
  OPENAI_API_KEY: '',
  // No stored provider credential either: without the master key nothing can be stored, so a
  // scan that holds the administrator account cannot make this API call a provider.
  CREDENTIAL_MASTER_KEY: '',
  OBJECT_STORE_SECRET_KEY: '',
  ANTHROPIC_SPEND_LIMIT_USD: '0',
  OPENAI_SPEND_LIMIT_USD: '0',
  WARM_SANDBOXES: '0',
  POSTGRES_DB: DATABASE,
  REDIS_KEY_PREFIX: 'incorta-secqa:',
  API_PORT: process.env['SECURITY_QA_API_PORT'] ?? '3101',
  // Its own port, so that it starts beside the development application.
  PREVIEW_GATEWAY_PORT: process.env['SECURITY_QA_PREVIEW_PORT'] ?? '3102',
});

const config = loadAppConfig(process.env);
if (config.providers.anthropic.apiKey !== undefined || config.providers.openai.apiKey !== undefined) {
  throw new Error('Refusing to start: a provider credential is configured.');
}

const server = new pg.Client({ connectionString: config.databaseUrl.replace(/\/[^/]+$/, '/postgres') });
await server.connect();
try {
  const exists = await server.query('select 1 from pg_database where datname = $1', [DATABASE]);
  if (exists.rowCount === 0) await server.query(`create database ${DATABASE}`);
} finally {
  await server.end();
}

const database = new Database(config);
try {
  await database.migrate();
  const password = randomBytes(24).toString('base64url');
  await new Sessions(database, config).createAdmin(ADMIN_EMAIL, password);
  const directory = fileURLToPath(new URL('../../../_incorta-local/', import.meta.url));
  mkdirSync(directory, { recursive: true });
  writeFileSync(`${directory}security-qa-admin.txt`, `${ADMIN_EMAIL}\n${password}\n`, { mode: 0o600 });
} finally {
  await database.close();
}

console.log(`Security-QA target: database ${DATABASE}, no provider credential, spending limits 0, port ${config.apiPort}.`);
await import('../src/main.js');
