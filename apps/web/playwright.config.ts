import { defineConfig } from '@playwright/test';

const WEB_PORT = '5273';
const API_PORT = '3901';

/**
 * Browser tests of the real stack: this web app, the real API, PostgreSQL, Redis, OpenSandbox
 * and the Claude Code CLI in real sandboxes. Only the model is replaced, by the local scripted
 * provider, so these tests are not evidence of a live provider integration.
 *
 * Needs `pnpm infra:up` and free host ports 80, 3901 and 5273.
 */
export default defineConfig({
  testDir: 'e2e',
  testMatch: '*.e2e.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 60_000 },
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    viewport: { width: 1440, height: 900 },
    // A click that cannot find its target fails with its reason, not with the test's whole timeout.
    actionTimeout: 30_000,
    trace: 'retain-on-failure',
    // BROWSER_CHANNEL=msedge or chrome runs the tests in an installed browser instead.
    ...(process.env['BROWSER_CHANNEL'] === undefined ? {} : { channel: process.env['BROWSER_CHANNEL'] }),
  },
  webServer: [
    {
      command: 'pnpm --filter @incorta/api browser-test-server',
      url: `http://127.0.0.1:${API_PORT}/api/health`,
      env: { BROWSER_TEST_API_PORT: API_PORT, BROWSER_TEST_WEB_PORT: WEB_PORT },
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
});
