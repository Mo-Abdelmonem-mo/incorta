import { HarnessAgentRunner } from '../../src/turns/harness-agent-runner.js';
import { startApi, testConfig } from './backend.js';
import { NO_POOL, sandboxes } from './sandbox.js';
import { STAND_INS } from './scripted-provider.js';

/**
 * The API as an operating-system process of its own, for the tests that kill it and start it
 * again. It is the same application the other integration tests start inside the test process:
 * the test database, the real harness and sandboxes, and every provider request sent to the
 * local stand-in, which the test that spawned this process runs itself.
 *
 * It resets nothing and cleans nothing up: what it finds in PostgreSQL and Redis is what the
 * process before it left there, which is the point. `TEST_API_OVERRIDES` is a JSON object of
 * environment overrides for `testConfig`; every credential in it is synthetic.
 */
const port = Number(process.env['TEST_API_PORT']);
if (!Number.isInteger(port) || port <= 0) throw new Error('TEST_API_PORT is not set.');
const overrides = JSON.parse(process.env['TEST_API_OVERRIDES'] ?? '{}') as Record<string, string>;
const config = testConfig(overrides);
const api = await startApi(config, new HarnessAgentRunner(sandboxes, config, STAND_INS, NO_POOL), port, STAND_INS);
// The one line the spawning test waits for.
console.log(`API process listening on ${api.url}`);
