import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: { name: 'unit', include: ['src/**/*.test.ts'], environment: 'node' },
      },
      {
        // The real application against PostgreSQL and Redis, with a scripted agent. No sandbox.
        test: {
          name: 'backend',
          include: ['test/**/*.backend.test.ts'],
          environment: 'node',
          testTimeout: 30_000,
          hookTimeout: 30_000,
          fileParallelism: false,
        },
      },
      {
        // Runs against the real local OpenSandbox server, PostgreSQL and Redis.
        test: {
          name: 'integration',
          include: ['test/**/*.integration.test.ts'],
          environment: 'node',
          testTimeout: 180_000,
          hookTimeout: 180_000,
          fileParallelism: false,
        },
      },
      {
        // Restarts the local OpenSandbox server with a test egress image, so it is run on its own.
        test: {
          name: 'tls',
          include: ['test/**/*.tls.test.ts'],
          environment: 'node',
          testTimeout: 180_000,
          hookTimeout: 300_000,
          fileParallelism: false,
        },
      },
      {
        // Timings against real sandboxes with a scripted provider. Run on request, never by CI.
        test: {
          name: 'bench',
          include: ['test/**/*.bench.ts'],
          environment: 'node',
          testTimeout: 3_600_000,
          hookTimeout: 600_000,
          fileParallelism: false,
        },
      },
    ],
  },
});
