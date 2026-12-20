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

const provider = new ScriptedProvider();
await provider.start();
await resetTestData(config);
const api = await startApi(config, new HarnessAgentRunner(sandboxes, { anthropic: { origin: STAND_IN_ORIGIN } }), port);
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
