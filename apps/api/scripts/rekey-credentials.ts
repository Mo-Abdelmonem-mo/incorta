/**
 * Moves the provider credentials stored in the control center from one master key to another.
 *
 *   1. Stop the API.
 *   2. In `.env`: copy the current CREDENTIAL_MASTER_KEY to CREDENTIAL_MASTER_KEY_PREVIOUS and
 *      put the new key (Base64 of 32 random bytes) in CREDENTIAL_MASTER_KEY.
 *   3. pnpm --filter @incorta/api credentials:rekey
 *   4. Remove CREDENTIAL_MASTER_KEY_PREVIOUS from `.env` and start the API.
 *
 * All stored credentials are re-encrypted in one transaction, or none is. Both keys are read
 * from the environment file, never from the command line; nothing of a key or a credential is
 * printed. Running it twice is harmless. If the previous key is lost there is nothing to move:
 * revoke the stored credentials in the control center and enter them again.
 */
import { fileURLToPath } from 'node:url';
import { loadAppConfig } from '../src/config/app-config.js';
import { Database } from '../src/database/database.js';
import { MASTER_KEY_BYTES } from '../src/providers/credential-cipher.js';
import { rekeyCredentials } from '../src/providers/credential-rekey.js';

try {
  process.loadEnvFile(fileURLToPath(new URL('../../../.env', import.meta.url)));
} catch {
  // The variables may already be in the environment.
}

function previousKey(): Buffer {
  const text = process.env['CREDENTIAL_MASTER_KEY_PREVIOUS'] ?? '';
  const key = Buffer.from(text, 'base64');
  if (text === '' || key.length !== MASTER_KEY_BYTES) throw new Error('CREDENTIAL_MASTER_KEY_PREVIOUS must be the Base64 of the 32-byte key the credentials were stored with.');
  return key;
}

let database: Database | undefined;
try {
  const config = loadAppConfig();
  if (config.credentialMasterKey === undefined) throw new Error('CREDENTIAL_MASTER_KEY must hold the new key.');
  const previous = previousKey();
  if (previous.equals(config.credentialMasterKey)) throw new Error('The previous key and the new key are the same.');
  const next = config.credentialMasterKey;
  database = new Database(config);
  await database.migrate();
  const result = await database.transaction((client) => rekeyCredentials(client, previous, next));
  console.log(`Stored credentials moved to the new key: ${result.rekeyed}. Already under it: ${result.alreadyCurrent}.`);
  console.log('Remove CREDENTIAL_MASTER_KEY_PREVIOUS from .env and start the API.');
} catch (error) {
  console.error(error instanceof Error ? error.message : 'The credentials were not moved.');
  process.exitCode = 1;
} finally {
  await database?.close();
}
