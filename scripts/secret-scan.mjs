// Runs a pinned Gitleaks image in redacted mode. Findings never print a secret value.
//   pnpm scan:secrets            staged changes (run before every commit)
//   pnpm scan:secrets --history  every commit reachable from the current checkout
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const IMAGE =
  'ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f';
const repo = fileURLToPath(new URL('../', import.meta.url));
const scanHistory = process.argv.includes('--history');

const result = spawnSync(
  'docker',
  [
    'run', '--rm', '--network', 'none',
    '--volume', `${repo}:/repo:ro`,
    IMAGE,
    'git', ...(scanHistory ? [] : ['--staged']),
    '--redact', '--no-banner', '--exit-code', '1',
    '/repo',
  ],
  { stdio: 'inherit' },
);

if (result.error) {
  console.error(`Secret scan could not run: ${result.error.message}`);
  process.exit(2);
}
process.exit(result.status ?? 2);
