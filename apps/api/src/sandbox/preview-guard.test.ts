import { createPublicKey, randomBytes, verify } from 'node:crypto';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { type AddressInfo, connect, createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GUARD_TIMEOUT_MS, guardedConnect, previewAnswer, previewKey, previewVerifier } from './preview-guard.js';

const SECRET = Buffer.from('a secret only the API can derive');
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');

/** Checks an answer the way the guard does: with the public half only. */
function accepts(verifier: string, challenge: string, answer: string): boolean {
  const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(verifier, 'hex')]), format: 'der', type: 'spki' });
  return /^[0-9a-f]{128}$/.test(answer) && verify(null, Buffer.from(`incorta/sandbox-preview/v1:${challenge}`), key, Buffer.from(answer, 'hex'));
}

const servers: Server[] = [];
function listen(onConnection: (socket: Socket) => void): Promise<number> {
  const server = createServer((socket) => {
    socket.on('error', () => undefined);
    onConnection(socket);
  });
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

/** One GET through `guardedConnect`: the status and body, or the error it failed with. */
function get(port: number, key = previewKey(SECRET, 'one')): Promise<{ status: number; body: string } | Error> {
  return new Promise((resolve) => {
    const request = httpRequest({ host: '127.0.0.1', port, path: '/page?x=1', createConnection: guardedConnect(key) });
    request.on('error', resolve);
    request.on('response', (response) => {
      let body = '';
      response.on('data', (part: Buffer) => (body += part.toString('utf8')));
      response.on('end', () => {
        resolve({ status: response.statusCode ?? 0, body });
      });
    });
    request.end();
  });
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

describe('the key that passes a sandbox preview guard', () => {
  it('is the same for the same sandbox, different for another, and checkable with its public half only', () => {
    const one = previewKey(SECRET, 'one');
    const challenge = randomBytes(32).toString('hex');
    expect(previewVerifier(one)).toMatch(/^[0-9a-f]{64}$/);
    expect(previewVerifier(previewKey(SECRET, 'one'))).toBe(previewVerifier(one));
    expect(previewVerifier(previewKey(SECRET, 'two'))).not.toBe(previewVerifier(one));
    expect(previewVerifier(previewKey(Buffer.from('another secret'), 'one'))).not.toBe(previewVerifier(one));

    expect(accepts(previewVerifier(one), challenge, previewAnswer(one, challenge))).toBe(true);
    // An answer is for one challenge and one sandbox.
    expect(accepts(previewVerifier(one), randomBytes(32).toString('hex'), previewAnswer(one, challenge))).toBe(false);
    expect(accepts(previewVerifier(one), challenge, previewAnswer(previewKey(SECRET, 'two'), challenge))).toBe(false);
  });
});

describe('a connection through a preview guard', () => {
  it('answers the guard, and the server behind it receives the request and nothing before it', async () => {
    const key = previewKey(SECRET, 'one');
    const received: string[] = [];
    const upstream = createHttpServer((request, response) => {
      received.push(`${request.method ?? ''} ${request.url ?? ''}`);
      response.end('the page');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const raw: Buffer[] = [];
    // A guard as the sidecar's: it greets, checks the first line, and joins the rest to the server.
    const port = await listen((socket) => {
      const challenge = randomBytes(32).toString('hex');
      socket.write(`incorta-preview v1 ${challenge}\n`);
      let line = Buffer.alloc(0);
      const onData = (part: Buffer): void => {
        line = Buffer.concat([line, part]);
        const end = line.indexOf(0x0a);
        if (end === -1) return;
        socket.off('data', onData);
        if (!accepts(previewVerifier(key), challenge, line.subarray(0, end).toString('ascii'))) {
          socket.destroy();
          return;
        }
        const server = connect((upstream.address() as AddressInfo).port, '127.0.0.1');
        raw.push(line.subarray(end + 1));
        server.write(line.subarray(end + 1));
        socket.on('data', (more: Buffer) => raw.push(more));
        socket.pipe(server).pipe(socket);
      };
      socket.on('data', onData);
    });
    try {
      expect(await get(port, key)).toEqual({ status: 200, body: 'the page' });
      expect(received).toEqual(['GET /page?x=1']);
      expect(Buffer.concat(raw).toString('latin1')).toMatch(/^GET \/page\?x=1 HTTP\/1\.1\r\n/);
      // Another sandbox's key does not pass.
      expect(await get(port, previewKey(SECRET, 'two'))).toBeInstanceOf(Error);
      expect(received).toHaveLength(1);
    } finally {
      await new Promise((resolve) => upstream.close(resolve));
    }
  });

  it('sends nothing to a listener that does not greet as the guard does', async () => {
    const seen: Buffer[] = [];
    const record = (socket: Socket): void => {
      socket.on('data', (part: Buffer) => seen.push(part));
    };
    // A web server waits for a request; the guard would have spoken first.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const silent = await listen(record);
    const waiting = get(silent);
    await vi.waitFor(() => {
      expect(vi.getTimerCount()).toBeGreaterThan(0);
    });
    vi.advanceTimersByTime(GUARD_TIMEOUT_MS + 1);
    expect(await waiting).toBeInstanceOf(Error);
    vi.useRealTimers();

    for (const greeting of ['HTTP/1.1 400 Bad Request\r\n\r\n', 'incorta-preview v2 abc\n', `incorta-preview v1 ${'A'.repeat(64)}\n`, 'x'.repeat(500)]) {
      const port = await listen((socket) => {
        record(socket);
        socket.write(greeting);
      });
      expect(await get(port)).toBeInstanceOf(Error);
    }
    const closing = await listen((socket) => {
      record(socket);
      socket.end();
    });
    expect(await get(closing)).toBeInstanceOf(Error);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(Buffer.concat(seen).length).toBe(0);
  });

  it('gives a listener that imitates the greeting one answer, good for that challenge only', async () => {
    const key = previewKey(SECRET, 'one');
    const challenge = 'ab'.repeat(32);
    let seen = Buffer.alloc(0);
    const port = await listen((socket) => {
      socket.write(`incorta-preview v1 ${challenge}\n`);
      socket.on('data', (part: Buffer) => {
        seen = Buffer.concat([seen, part]);
        // It then behaves as a server would, to see all that is sent.
        if (seen.includes('\r\n\r\n')) socket.end('HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok');
      });
    });
    expect(await get(port, key)).toEqual({ status: 200, body: 'ok' });
    const [answer = '', ...rest] = seen.toString('latin1').split('\n');
    expect(accepts(previewVerifier(key), challenge, answer)).toBe(true);
    expect(accepts(previewVerifier(key), 'cd'.repeat(32), answer)).toBe(false);
    // After the answer comes the request, and the request carries nothing of the key.
    expect(rest.join('\n')).toMatch(/^GET \/page\?x=1 HTTP\/1\.1\r\n/);
    expect(rest.join('\n')).not.toContain(answer);
    const seed = key.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
    for (const form of [seed.toString('hex'), seed.toString('base64'), seed.toString('base64url'), seed.toString('latin1')]) {
      expect(seen.toString('latin1')).not.toContain(form);
    }
  });
});
