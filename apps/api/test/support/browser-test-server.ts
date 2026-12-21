import { Sessions } from '../../src/auth/principal.js';
import { Database } from '../../src/database/database.js';
import { HarnessAgentRunner } from '../../src/turns/harness-agent-runner.js';
import { resetTestData, startApi, testConfig } from './backend.js';
import { NO_POOL, sandboxes } from './sandbox.js';
import { ScriptedProvider, STAND_INS } from './scripted-provider.js';

/**
 * The API that the browser tests drive: the real application, harness, Claude Code CLI and
 * sandboxes, on the test database, with the model replaced by the local scripted provider.
 * Nothing here calls a real provider, and the key it holds is a synthetic value.
 *
 * It also creates one administrator for the control-center tests. The address and password are
 * synthetic, exist only in the test database and are repeated in apps/web/e2e/support.ts.
 *
 * Run with `pnpm --filter @incorta/api browser-test-server`; it stops on Ctrl+C.
 */
const config = testConfig({
  ANTHROPIC_API_KEY: `canary-browser-test-${crypto.randomUUID()}`,
  WEB_PORT: process.env['BROWSER_TEST_WEB_PORT'] ?? '5273',
  // Every test signs in again from the same address; the limit has its own backend test.
  RATE_LIMIT_SIGN_INS_PER_QUARTER_HOUR: '100000',
});
const ADMIN_EMAIL = 'admin@example.test';
const ADMIN_PASSWORD = 'a synthetic test password';
const port = Number(process.env['BROWSER_TEST_API_PORT'] ?? '3901');

// A run that was killed could not clean up (on Windows the process gets no signal), so the
// sandboxes its chats left behind are removed before the data that names them is.
const previous = new Database(config);
try {
  const left = await previous.query<{ sandbox_id: string }>('select sandbox_id from chats where sandbox_id is not null');
  for (const { sandbox_id: sandboxId } of left.rows) await sandboxes.destroy(sandboxId).catch(() => undefined);
} catch {
  // First run: the test database does not exist yet.
} finally {
  await previous.close();
}

const provider = new ScriptedProvider();
await provider.start();
await resetTestData(config);
// Before the API listens, so the account exists by the time a browser can ask for it.
const accounts = new Database(config);
try {
  await new Sessions(accounts).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
} finally {
  await accounts.close();
}
// The application's own provider calls (a connection test, a model list) go to the stand-in too.
const api = await startApi(config, new HarnessAgentRunner(sandboxes, config, STAND_INS, NO_POOL), port, STAND_INS);
console.log(`Browser-test API listening on ${api.url}`);

let stopping = false;
const stop = async (): Promise<void> => {
  if (stopping) return;
  stopping = true;
  // Deleting a chat destroys its sandbox, so none is left behind.
  const chats = await api.database.query<{ sandbox_id: string | null }>('select sandbox_id from chats');
  for (const { sandbox_id: sandboxId } of chats.rows) {
    if (sandboxId !== null) await sandboxes.destroy(sandboxId).catch(() => undefined);
  }
  await api.close();
  await provider.stop();
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
