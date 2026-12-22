// Creates .env from .env.example and fills the local-only infrastructure secrets.
// Existing values are kept, so the script is safe to run again. No value is printed.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const examplePath = fileURLToPath(new URL('.env.example', root));
const envPath = fileURLToPath(new URL('.env', root));

const PLACEHOLDER = 'GENERATE_ME';
const DETECT = 'DETECT_ME';
// Any small image that is already pinned for the stack and has `getent`.
const PROBE_IMAGE = 'postgres:18.7-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5';

/** The IPv4 address containers on the default bridge use to reach this host. Empty when Docker cannot tell. */
function hostAddressSeenFromContainers() {
  try {
    const output = execFileSync(
      'docker',
      ['run', '--rm', '--add-host', 'host.docker.internal:host-gateway', '--entrypoint', 'getent', PROBE_IMAGE, 'ahostsv4', 'host.docker.internal'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 120_000 },
    );
    return /^(\d{1,3}(?:\.\d{1,3}){3})\s/m.exec(output)?.[1] ?? '';
  } catch {
    return '';
  }
}

function parse(text) {
  const values = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (match) values.set(match[1], match[2]);
  }
  return values;
}

const existing = existsSync(envPath) ? parse(readFileSync(envPath, 'utf8')) : new Map();
const generated = [];

const templateKeys = new Set();
const lines = readFileSync(examplePath, 'utf8')
  .split(/\r?\n/)
  .map((line) => {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (!match) return line;
    const [, key, exampleValue] = match;
    templateKeys.add(key);
    const current = existing.get(key);
    if (current !== undefined && current !== PLACEHOLDER && current !== DETECT) return `${key}=${current}`;
    if (exampleValue === DETECT) {
      const address = hostAddressSeenFromContainers();
      const registryPort = existing.get('REGISTRY_PORT') ?? '4873';
      generated.push(address === '' ? `${key} (not detected, left empty)` : key);
      return `${key}=${address === '' ? '' : `http://${address}:${registryPort}`}`;
    }
    if (exampleValue !== PLACEHOLDER) return line;
    generated.push(key);
    // The key that encrypts stored provider credentials: AES-256 takes exactly 32 bytes, read as Base64.
    if (key === 'CREDENTIAL_MASTER_KEY') return `${key}=${randomBytes(32).toString('base64')}`;
    return `${key}=${randomBytes(24).toString('hex')}`;
  });

// Keep settings the template does not know about instead of dropping them on a re-run.
const extra = [...existing].filter(([key]) => !templateKeys.has(key)).map(([key, value]) => `${key}=${value}`);
const output = [...lines.join('\n').trimEnd().split('\n'), ...extra, ''].join('\n');

writeFileSync(envPath, output, { mode: 0o600 });
console.log(
  generated.length > 0
    ? `.env written. Generated: ${generated.join(', ')}`
    : '.env is up to date. Nothing generated.',
);
