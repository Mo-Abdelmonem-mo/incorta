import { createHmac, createPrivateKey, createPublicKey, type KeyObject, sign } from 'node:crypto';
import type { ClientRequestArgs } from 'node:http';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';

/**
 * The API's side of the guard in front of a sandbox's preview port (`egress/incorta_preview.py`).
 *
 * The port is published on this machine, and the sandbox server forwards to it, so without the
 * guard any local program could read what a chat serves. The guard speaks first: it sends a
 * random challenge, and joins the connection to the workspace's server only when the answer is
 * a signature made with the sandbox's own key. That key is derived here and exists nowhere
 * else: the sidecar is given its public half, and what crosses the connection is one signature
 * over one challenge. Whatever answers on the port instead of the guard therefore learns
 * nothing it could use, and the workspace's server never sees any of it.
 */

/** What the signature covers besides the challenge. The same text is in the guard. */
const SIGNED_LABEL = 'incorta/sandbox-preview/v1:';
const GREETING = /^incorta-preview v1 ([0-9a-f]{64})$/;
/** A guard answers at once; a line this long is not its greeting. */
const GREETING_LIMIT = 128;
/** How long the guard has to greet. Past it, the connection is not to a guard that will serve. */
export const GUARD_TIMEOUT_MS = 5000;
/** The fixed start of an Ed25519 private key in PKCS #8, before its 32 bytes. */
const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');

/** The key that passes one sandbox's guard, from a secret only this process can derive and the sandbox's nonce. */
export function previewKey(secret: Buffer, nonce: string): KeyObject {
  const seed = createHmac('sha256', secret).update(nonce).digest();
  return createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: 'der', type: 'pkcs8' });
}

/** The public half, as the guard is given it: enough to check an answer, not to make one. */
export function previewVerifier(key: KeyObject): string {
  return createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
}

/** The answer to one challenge. */
export function previewAnswer(key: KeyObject, challenge: string): string {
  return sign(null, Buffer.from(SIGNED_LABEL + challenge, 'ascii'), key).toString('hex');
}

/** What Node's HTTP client takes as `createConnection`, for a request made without an agent. */
export type GuardedConnect = (options: ClientRequestArgs, done: (error: Error | null, socket: Duplex) => void) => undefined;

/**
 * Opens connections to a guarded preview port. The socket is handed over once the guard has
 * been answered, with nothing read past its greeting, so the request that follows is the first
 * thing the workspace's server receives.
 */
export function guardedConnect(key: KeyObject): GuardedConnect {
  return (options, done) => {
    const socket = connect({ host: options.host ?? '127.0.0.1', port: Number(options.port) });
    let greeting = '';
    const settle = (error: Error | null): void => {
      clearTimeout(timer);
      socket.off('readable', onReadable);
      socket.off('error', settle);
      socket.off('close', onClose);
      if (error !== null) socket.destroy();
      done(error, socket);
    };
    const onClose = (): void => {
      settle(new Error('The preview port closed before greeting.'));
    };
    const timer = setTimeout(() => {
      settle(new Error('The preview port did not greet in time.'));
    }, GUARD_TIMEOUT_MS);
    // One byte at a time, so that nothing after the greeting is taken from the HTTP client.
    const onReadable = (): void => {
      for (let byte = socket.read(1) as Buffer | null; byte !== null; byte = socket.read(1) as Buffer | null) {
        if (byte[0] !== 0x0a) {
          greeting += byte.toString('latin1');
          if (greeting.length <= GREETING_LIMIT) continue;
        }
        const challenge = GREETING.exec(greeting)?.[1];
        if (challenge === undefined) {
          settle(new Error('The preview port is not answered by its guard.'));
        } else {
          socket.write(`${previewAnswer(key, challenge)}\n`);
          settle(null);
        }
        return;
      }
    };
    socket.on('readable', onReadable);
    socket.on('error', settle);
    socket.on('close', onClose);
    return undefined;
  };
}
