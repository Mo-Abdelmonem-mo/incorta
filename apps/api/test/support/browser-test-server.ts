import { Database } from '../../src/database/database.js';
import { HarnessAgentRunner } from '../../src/turns/harness-agent-runner.js';
import { resetTestData, startApi, testConfig } from './backend.js';
import { sandboxes } from './sandbox.js';
import { ScriptedProvider, STAND_IN_ORIGIN } from './scripted-provider.js';

/**
 * The API that the browser tests drive: the real application, harness, Claude Code CLI and
 * sandboxes, on the test database, with the model replaced by the local scripted provider.
 * Nothing here calls a real provider, and the key it holds is a synthetic value.
 *
 * Run with `pnpm --filter @incorta/api browser-test-server`; it stops on Ctrl+C.
 */
const config = testConfig({
  ANTHROPIC_API_KEY: `canary-browser-test-${crypto.randomUUID()}`,
  WEB_PORT: process.env['BROWSER_TEST_WEB_PORT'] ?? '5273',
});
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
const api = await startApi(config, new HarnessAgentRunner(sandboxes, config, { anthropic: { origin: STAND_IN_ORIGIN } }), port);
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
