// Creates .env from .env.example and fills the local-only infrastructure secrets.
// Existing values are kept, so the script is safe to run again. No value is printed.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const examplePath = fileURLToPath(new URL('.env.example', root));
const envPath = fileURLToPath(new URL('.env', root));

const PLACEHOLDER = 'GENERATE_ME';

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
    if (current !== undefined && current !== PLACEHOLDER) return `${key}=${current}`;
    if (exampleValue !== PLACEHOLDER) return line;
    generated.push(key);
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
