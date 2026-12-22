import { defineConfig } from '@playwright/test';

const PORT = '5443';

/**
 * The application and its previews on one site, over HTTPS, attacked from a preview in a real
 * browser. No sandbox and no model: see apps/api/test/support/https-server.ts. Needs `pnpm infra:up`.
 */
export default defineConfig({
  testDir: 'e2e/https',
  testMatch: '*.https.ts',
  workers: 1,
  retries: 0,
  timeout: 60_000,
  reporter: [['list']],
  use: {
    baseURL: 'https://app.example.test',
    ignoreHTTPSErrors: true,
    launchOptions: { args: [`--host-resolver-rules=MAP *.example.test:443 127.0.0.1:${PORT}`] },
    ...(process.env['BROWSER_CHANNEL'] === undefined ? {} : { channel: process.env['BROWSER_CHANNEL'] }),
  },
  webServer: {
    command: 'pnpm --filter @incorta/api https-test-server',
    url: `https://127.0.0.1:${PORT}/`,
    ignoreHTTPSErrors: true,
    env: { HTTPS_TEST_PORT: PORT, TEST_SHARD: '9' },
    reuseExistingServer: false,
    timeout: 90_000,
  },
});
