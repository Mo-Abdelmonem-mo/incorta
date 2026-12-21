import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { credentialFingerprint, CredentialUnreadableError, KEY_VERSION, openCredential, sealCredential } from './credential-cipher.js';

const masterKey = Buffer.from('canary-master-key-0123456789abcd', 'utf8');
const otherKey = Buffer.from('canary-other-key-0123456789abcde', 'utf8');
const VALUE = 'canary-cipher-test-value-0123456789';

describe('stored credential encryption', () => {
  it('round-trips a value and stores nothing readable', () => {
    const sealed = sealCredential(masterKey, 'anthropic', VALUE);
    expect(sealed.keyVersion).toBe(KEY_VERSION);
    expect(sealed.nonce).toHaveLength(12);
    expect(sealed.authTag).toHaveLength(16);
    expect(sealed.ciphertext.toString('latin1')).not.toContain('canary');
    expect(openCredential(masterKey, 'anthropic', sealed)).toBe(VALUE);
  });

  it('uses a new nonce for every encryption, so the same value never encrypts the same way', () => {
    const first = sealCredential(masterKey, 'anthropic', VALUE);
    const second = sealCredential(masterKey, 'anthropic', VALUE);
    expect(first.nonce.equals(second.nonce)).toBe(false);
    expect(first.ciphertext.equals(second.ciphertext)).toBe(false);
  });

  it('refuses a ciphertext, nonce or tag that was changed by one bit', () => {
    for (const part of ['ciphertext', 'nonce', 'authTag'] as const) {
      const sealed = sealCredential(masterKey, 'anthropic', VALUE);
      const changed = Buffer.from(sealed[part]);
      changed[0] = (changed[0] ?? 0) ^ 1;
      expect(() => openCredential(masterKey, 'anthropic', { ...sealed, [part]: changed })).toThrow(CredentialUnreadableError);
    }
  });

  it('refuses a truncated tag and a nonce of another length', () => {
    const sealed = sealCredential(masterKey, 'anthropic', VALUE);
    expect(() => openCredential(masterKey, 'anthropic', { ...sealed, authTag: sealed.authTag.subarray(0, 4) })).toThrow(CredentialUnreadableError);
    expect(() => openCredential(masterKey, 'anthropic', { ...sealed, nonce: Buffer.concat([sealed.nonce, Buffer.alloc(4)]) })).toThrow(CredentialUnreadableError);
  });

  it('refuses a row moved to another provider or labelled with another key version', () => {
    const sealed = sealCredential(masterKey, 'anthropic', VALUE);
    expect(() => openCredential(masterKey, 'openai', sealed)).toThrow(CredentialUnreadableError);
    expect(() => openCredential(masterKey, 'anthropic', { ...sealed, keyVersion: KEY_VERSION + 1 })).toThrow(CredentialUnreadableError);
  });

  it('refuses the wrong master key, and the error carries no value', () => {
    const sealed = sealCredential(masterKey, 'anthropic', VALUE);
    let message = '';
    try {
      openCredential(otherKey, 'anthropic', sealed);
    } catch (error) {
      message = error instanceof Error ? `${error.name} ${error.message} ${error.stack ?? ''}` : String(error);
    }
    expect(message).toContain('CredentialUnreadableError');
    expect(message).not.toContain('canary');
  });

  it('refuses a master key that is missing or not 32 bytes, for sealing, opening and the fingerprint', () => {
    for (const bad of [Buffer.alloc(0), randomBytes(16), randomBytes(33)]) {
      expect(() => sealCredential(bad, 'anthropic', VALUE)).toThrow('32 bytes');
      expect(() => openCredential(bad, 'anthropic', sealCredential(masterKey, 'anthropic', VALUE))).toThrow('32 bytes');
      expect(() => credentialFingerprint(bad, 'anthropic', VALUE)).toThrow('32 bytes');
    }
  });

  it('gives a fingerprint that is stable, differs by value, provider and master key, and is no part of the value', () => {
    const print = credentialFingerprint(masterKey, 'anthropic', VALUE);
    expect(print).toMatch(/^[0-9a-f]{8}$/);
    expect(credentialFingerprint(masterKey, 'anthropic', VALUE)).toBe(print);
    expect(credentialFingerprint(masterKey, 'anthropic', `${VALUE}x`)).not.toBe(print);
    expect(credentialFingerprint(masterKey, 'openai', VALUE)).not.toBe(print);
    expect(credentialFingerprint(otherKey, 'anthropic', VALUE)).not.toBe(print);
    expect(VALUE).not.toContain(print);
  });
});
