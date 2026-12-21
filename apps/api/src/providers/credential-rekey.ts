import type pg from 'pg';
import { credentialFingerprint, openCredential, sealCredential } from './credential-cipher.js';

export interface RekeyResult {
  /** Stored credentials now encrypted under the new key. */
  rekeyed: number;
  /** Stored credentials that were already readable with the new key and were left as they are. */
  alreadyCurrent: number;
}

/** A stored credential that neither key reads. Names the provider and nothing else. */
export class RekeyUnreadableError extends Error {
  constructor(readonly providerId: string) {
    super(`The stored credential of ${providerId} is readable with neither key. Nothing was changed.`);
    this.name = 'RekeyUnreadableError';
  }
}

interface Row {
  id: string;
  providerId: string;
  keyVersion: number;
  ciphertext: Buffer;
  nonce: Buffer;
  authTag: Buffer;
}

/**
 * Re-encrypts every stored provider credential from one master key to another, inside the
 * caller's transaction. All of them or none: a row that neither key reads stops the run before
 * anything is written. Each new row is read back with the new key before it counts. Running it
 * again after it succeeded changes nothing. Revoked rows hold no ciphertext and are not touched.
 *
 * No value is returned, logged or put into an error.
 */
export async function rekeyCredentials(client: pg.PoolClient, previousKey: Buffer, nextKey: Buffer): Promise<RekeyResult> {
  const { rows } = await client.query<Row>(
    `select id, provider_id as "providerId", key_version as "keyVersion", ciphertext, nonce, auth_tag as "authTag"
     from provider_credentials where revoked_at is null order by id for update`,
  );
  const result: RekeyResult = { rekeyed: 0, alreadyCurrent: 0 };
  for (const row of rows) {
    try {
      openCredential(nextKey, row.providerId, row);
      result.alreadyCurrent += 1;
      continue;
    } catch {
      // Not under the new key yet.
    }
    let value: string;
    try {
      value = openCredential(previousKey, row.providerId, row);
    } catch {
      throw new RekeyUnreadableError(row.providerId);
    }
    const sealed = sealCredential(nextKey, row.providerId, value);
    if (openCredential(nextKey, row.providerId, sealed) !== value) throw new RekeyUnreadableError(row.providerId);
    await client.query(
      `update provider_credentials set key_version = $2, ciphertext = $3, nonce = $4, auth_tag = $5, fingerprint = $6 where id = $1`,
      [row.id, sealed.keyVersion, sealed.ciphertext, sealed.nonce, sealed.authTag, credentialFingerprint(nextKey, row.providerId, value)],
    );
    result.rekeyed += 1;
  }
  return result;
}
