/**
 * Creates an administrator account, or resets the password of an existing one.
 * Run on the host: `pnpm admin:create someone@example.com`. The password is typed at the
 * prompt, twice, and is not shown, stored in shell history or passed on a command line.
 */
import { stdin, stdout } from 'node:process';
import { fileURLToPath } from 'node:url';
import { Sessions } from '../src/auth/principal.js';
import { loadAppConfig } from '../src/config/app-config.js';
import { Database } from '../src/database/database.js';

function readHidden(label: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!stdin.isTTY) {
      reject(new Error('Run this in an interactive terminal: the password is typed, not piped.'));
      return;
    }
    stdout.write(label);
    stdin.setRawMode(true);
    stdin.resume();
    let typed = '';
    const onData = (data: Buffer): void => {
      for (const character of data.toString('utf8')) {
        if (character === '\r' || character === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          stdout.write('\n');
          resolve(typed);
          return;
        }
        if (character === '\u0003') {
          stdin.setRawMode(false);
          reject(new Error('Cancelled.'));
          return;
        }
        if (character === '\u007f' || character === '\b') typed = typed.slice(0, -1);
        else typed += character;
      }
    };
    stdin.on('data', onData);
  });
}

try {
  process.loadEnvFile(fileURLToPath(new URL('../../../.env', import.meta.url)));
} catch {
  // The variables may already be in the environment.
}

const email = process.argv[2];
if (email === undefined) {
  console.error('Usage: pnpm admin:create <e-mail address>');
  process.exit(1);
}

const config = loadAppConfig();
const database = new Database(config);
try {
  const password = await readHidden('Password (at least 12 characters): ');
  if ((await readHidden('Repeat the password: ')) !== password) throw new Error('The two passwords differ.');
  await database.migrate();
  await new Sessions(database, config).createAdmin(email, password);
  console.log(`Administrator ${email.trim().toLowerCase()} is ready. Sign in at /admin.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'The account was not created.');
  process.exitCode = 1;
} finally {
  await database.close();
}
