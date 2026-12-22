import { createServer } from 'node:http';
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
  // Room for the few OpenAI turns of the browser tests. OpenAI still has no key here, so it stays
  // "not configured" until a test stores a synthetic one, and only the local stand-in is ever asked.
  OPENAI_SPEND_LIMIT_USD: '5',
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
// Only for the dry walk-through (apps/web/playwright.live.config.ts), which tries the connection
// test and model discovery: the stand-in then lists these ids. Every other run gets `ok`, as before.
const listed = (process.env['BROWSER_TEST_MODEL_IDS'] ?? '').split(',').filter((id) => id !== '');
if (listed.length > 0) provider.modelIds = listed;
await provider.start();
await resetTestData(config);
// Before the API listens, so the account exists by the time a browser can ask for it.
const accounts = new Database(config);
try {
  await new Sessions(accounts, config).createAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
} finally {
  await accounts.close();
}
// The application's own provider calls (a connection test, a model list) go to the stand-in too.
// The stand-in's usual name resolves only inside a sandbox, so the walk-through, which does run a
// connection test from this process, reaches the same stand-in over loopback. Sandboxes are
// unaffected: the agent runner keeps STAND_INS.
const own = listed.length > 0 ? ({ mode: 'stand-in', origins: { anthropic: 'http://127.0.0.1', openai: 'http://127.0.0.1' } } as const) : STAND_INS;
const api = await startApi(config, new HarnessAgentRunner(sandboxes, config, STAND_INS, NO_POOL), port, own);
console.log(`Browser-test API listening on ${api.url}`);

// For the browser tests only, on loopback: `PUT /idle-stop-seconds/<n>` changes how long a sandbox
// may sit unused before it is saved and stopped, and answers with the value it replaced, so one
// test can make that time short and put it back. The stopping itself is still done by the
// application's own timer. Without this port the rest of the browser tests run as before.
const control = createServer((request, response) => {
  const seconds = /^\/idle-stop-seconds\/(\d{1,5})$/.exec(request.url ?? '')?.[1];
  if (request.method !== 'PUT' || seconds === undefined) {
    response.writeHead(404).end();
    return;
  }
  const replaced = config.sandbox.idleStopSeconds;
  config.sandbox.idleStopSeconds = Number(seconds);
  response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ previous: replaced }));
});
control.on('error', (error) => {
  console.warn(`The browser-test control port is not available: ${error.message}`);
});
control.listen(Number(process.env['BROWSER_TEST_CONTROL_PORT'] ?? '3902'), '127.0.0.1');

let stopping = false;
const stop = async (): Promise<void> => {
  if (stopping) return;
  stopping = true;
  // Deleting a chat destroys its sandbox, so none is left behind.
  const chats = await api.database.query<{ sandbox_id: string | null }>('select sandbox_id from chats');
  for (const { sandbox_id: sandboxId } of chats.rows) {
    if (sandboxId !== null) await sandboxes.destroy(sandboxId).catch(() => undefined);
  }
  control.close();
  await api.close();
  await provider.stop();
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
