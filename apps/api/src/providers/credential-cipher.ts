import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';

/**
 * Encryption of stored provider credentials: AES-256-GCM with a key that lives on the host
 * (CREDENTIAL_MASTER_KEY) and never in the database. Each encryption uses a new random nonce.
 * The provider id and the key version are authenticated with the ciphertext, so a row that was
 * altered, moved to another provider or written under another key does not decrypt.
 *
 * Nothing here logs, and no error carries a value.
 */

/** The version stored with each row. One master key exists today; a rotation would add a second. */
export const KEY_VERSION = 1;
export const MASTER_KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export interface SealedCredential {
  keyVersion: number;
  ciphertext: Buffer;
  nonce: Buffer;
  authTag: Buffer;
}

/** Thrown for every reason a stored credential cannot be read. Says nothing about which. */
export class CredentialUnreadableError extends Error {
  constructor() {
    super('The stored credential could not be decrypted.');
    this.name = 'CredentialUnreadableError';
  }
}

function assertMasterKey(masterKey: Buffer): void {
  if (masterKey.length !== MASTER_KEY_BYTES) throw new Error('The credential master key must be 32 bytes.');
}

const associatedData = (providerId: string, keyVersion: number): Buffer =>
  Buffer.from(`incorta:provider-credential:${providerId}:${keyVersion}`, 'utf8');

export function sealCredential(masterKey: Buffer, providerId: string, value: string): SealedCredential {
  assertMasterKey(masterKey);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', masterKey, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(associatedData(providerId, KEY_VERSION));
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return { keyVersion: KEY_VERSION, ciphertext, nonce, authTag: cipher.getAuthTag() };
}

/** Returns the value, or throws `CredentialUnreadableError`. Never returns a partial or unauthenticated value. */
export function openCredential(masterKey: Buffer, providerId: string, sealed: SealedCredential): string {
  assertMasterKey(masterKey);
  if (sealed.keyVersion !== KEY_VERSION || sealed.nonce.length !== NONCE_BYTES || sealed.authTag.length !== TAG_BYTES) {
    throw new CredentialUnreadableError();
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', masterKey, sealed.nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(associatedData(providerId, sealed.keyVersion));
    decipher.setAuthTag(sealed.authTag);
    // `final` is what checks the tag; nothing is returned before it has passed.
    return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new CredentialUnreadableError();
  }
}

/**
 * Eight hex digits that tell one stored key from another without revealing either: a keyed hash
 * under a key derived from the master key, so it cannot be computed or tested without the host's
 * key. Not the key's last characters, which are part of the secret.
 */
export function credentialFingerprint(masterKey: Buffer, providerId: string, value: string): string {
  assertMasterKey(masterKey);
  const key = Buffer.from(hkdfSync('sha256', masterKey, Buffer.alloc(0), 'incorta provider credential fingerprint', 32));
  return createHmac('sha256', key).update(`${providerId}\n${value}`, 'utf8').digest('hex').slice(0, 8);
}
