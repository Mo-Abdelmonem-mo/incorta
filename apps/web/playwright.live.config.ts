import { defineConfig } from '@playwright/test';

/** The only value of LIVE_PROVIDER_TESTS that allows requests to a real, paid model provider. */
const APPROVAL = 'I-approve-paid-requests';
const requested = process.env['LIVE_PROVIDER_TESTS'];
// Anything else that is set is refused, so a typo cannot be read as "dry" or as approval.
if (requested !== undefined && requested !== '' && requested !== APPROVAL) {
  throw new Error(`LIVE_PROVIDER_TESTS is set but is not the approval phrase. Unset it for a dry run, or set it to exactly "${APPROVAL}".`);
}

/** True only with the operator's explicit approval in the environment. */
export const LIVE = requested === APPROVAL;
export const MODE: 'live' | 'dry' = LIVE ? 'live' : 'dry';

const WEB_PORT = '5273';
const API_PORT = '3901';

/**
 * The validation walk-through of the workspace (e2e/live), in one of two modes.
 *
 * Dry (default): the same stack as `pnpm test:browser`, with the scripted provider. It proves
 * the walk-through itself and is not evidence of a live provider integration. Needs
 * `pnpm infra:up` and free host ports 80, 3901 and 5273.
 *
 * Live: nothing is started here. It drives the operator's running `pnpm dev` at localhost:5173,
 * which calls the real providers with the keys and limits in the operator's `.env`. Needs
 * LIVE_ADMIN_EMAIL, LIVE_ADMIN_PASSWORD, LIVE_PROVIDERS, LIVE_MAX_USD_ANTHROPIC and
 * LIVE_MAX_USD_OPENAI (e2e/live/plan.ts). Nothing is recorded that could hold a cookie or
 * a typed password: no trace, no video, no failure screenshots.
 */
export default defineConfig({
  testDir: 'e2e/live',
  testMatch: '*.live.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 45 * 60_000,
  expect: { timeout: 60_000 },
  reporter: [['list']],
  use: {
    baseURL: LIVE ? 'http://localhost:5173' : `http://localhost:${WEB_PORT}`,
    viewport: { width: 1440, height: 900 },
    // Without these a click on something a model never produced would wait out the whole run.
    actionTimeout: 30_000,
    navigationTimeout: 60_000,
    trace: 'off',
    video: 'off',
    screenshot: 'off',
    ...(process.env['BROWSER_CHANNEL'] === undefined ? {} : { channel: process.env['BROWSER_CHANNEL'] }),
  },
  ...(LIVE
    ? {}
    : {
        webServer: [
          {
            command: 'pnpm --filter @incorta/api browser-test-server',
            url: `http://127.0.0.1:${API_PORT}/api/health`,
            env: {
              BROWSER_TEST_API_PORT: API_PORT,
              BROWSER_TEST_WEB_PORT: WEB_PORT,
              // What the stand-in lists as "the models this key can see": the catalog's, and one it does not have.
              BROWSER_TEST_MODEL_IDS: 'claude-sonnet-5-5,claude-haiku-5-5,gpt-5.6-sol,gpt-5.4-mini,scripted-only-model',
            },
            reuseExistingServer: false,
            timeout: 120_000,
          },
          {
            command: 'pnpm exec vite',
            url: `http://localhost:${WEB_PORT}`,
            env: { API_PORT, WEB_PORT },
            reuseExistingServer: false,
            timeout: 60_000,
          },
        ],
      }),
});
