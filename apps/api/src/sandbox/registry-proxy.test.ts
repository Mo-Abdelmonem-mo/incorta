import { createServer, type IncomingMessage, type Server } from 'node:http';
import { type AddressInfo, connect, type Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { clientPrefix, createRegistryProxy, replaceInStream } from '../../../../registry/proxy.mjs';
import { packageRegistryUrl } from './opensandbox.service.js';

const listen = (server: Server): Promise<string> =>
  new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });
  });

const SECRET = 'a-test-secret-of-more-than-32-characters';
const PUBLIC = 'http://10.1.2.3:4873';

describe('read-only package mirror', () => {
  const seen: Array<Pick<IncomingMessage, 'method' | 'url' | 'headers'>> = [];
  const elsewhere: string[] = [];
  /** Requests the upstream is holding open, for the tests about requests in progress. */
  const held: Array<() => void> = [];
  let upstream: Server;
  let other: Server;
  let proxy: Server;
  let url = '';
  let upstreamUrl = '';
  /** A new sandbox, as the API would issue it: its own prefix and its own limits. */
  const sandbox = (): string => url + clientPrefix(SECRET, crypto.randomUUID().replaceAll('-', ''));
  let own = '';

  beforeAll(async () => {
    other = createServer((request, response) => {
      elsewhere.push(request.url ?? '');
      response.end('elsewhere');
    });
    const otherUrl = await listen(other);
    upstream = createServer((request, response) => {
      seen.push({ method: request.method, url: request.url, headers: request.headers });
      if (request.url === '/moved') response.writeHead(302, { location: `${otherUrl}/stolen` }).end();
      else if (request.url === '/missing') response.writeHead(404).end('{}');
      else if (request.url === '/slow') held.push(() => response.end('{}'));
      else if (request.url === '/big/-/big-1.0.0.tgz') response.end(Buffer.alloc(16 * 1024 * 1024));
      else if (request.url?.endsWith('.tgz') === true) response.end(Buffer.from([1, 2, 3]));
      else response.end(JSON.stringify({ name: 'pkg', versions: { '1.0.0': { dist: { tarball: `${upstreamUrl}/pkg/-/pkg-1.0.0.tgz` } } } }));
    });
    upstreamUrl = await listen(upstream);
    proxy = createRegistryProxy({ upstream: upstreamUrl, publicUrl: PUBLIC, tokenSecret: SECRET, requestsPerMinute: 40, maxConcurrent: 2, maxQueued: 2, log: () => undefined });
    url = await listen(proxy);
    own = sandbox();
  });

  afterAll(() => {
    for (const server of [proxy, upstream, other]) server.close();
  });

  it('serves metadata with tarball links pointed back at the sandbox own prefix, and tarballs unchanged', async () => {
    const prefix = own.slice(url.length);
    for (const path of ['/pkg', '/@scope%2fpkg', '/@scope/pkg']) {
      const metadata = await (await fetch(own + path, { headers: { authorization: 'Bearer token', cookie: 'a=b' } })).text();
      expect(metadata).toContain(`"tarball":"${PUBLIC}${prefix}/pkg/-/pkg-1.0.0.tgz"`);
      expect(metadata).not.toContain(upstreamUrl);
    }
    const tarball = await fetch(`${own}/@scope/pkg/-/pkg-1.0.0.tgz?ignored=1`);
    expect([...new Uint8Array(await tarball.arrayBuffer())]).toEqual([1, 2, 3]);
    // Nothing the client sent beyond the package path reaches the registry: no token either.
    expect(seen.map((request) => request.url)).toEqual(['/pkg', '/@scope%2fpkg', '/@scope/pkg', '/@scope/pkg/-/pkg-1.0.0.tgz']);
    expect(seen.every((request) => request.headers.authorization === undefined && request.headers.cookie === undefined)).toBe(true);
  });

  it('serves only a sandbox that holds a token the API issued', async () => {
    const before = seen.length;
    const prefix = clientPrefix(SECRET, 'a'.repeat(32));
    const forged = [
      '/pkg',
      `/c/${'a'.repeat(32)}.${'A'.repeat(43)}/pkg`,
      `${clientPrefix('another-secret-of-more-than-32-characters', 'a'.repeat(32))}/pkg`,
      `${prefix.slice(0, -1)}/pkg`,
      `${prefix.replace('aaaa', 'aaab')}/pkg`,
    ];
    for (const path of forged) expect((await fetch(url + path)).status, path).toBe(403);
    expect(seen.length).toBe(before);
    // The address the API hands a sandbox is one the mirror accepts.
    const issued = packageRegistryUrl({ url, tokenSecret: SECRET });
    expect((await fetch(`${issued}pkg`)).status).toBe(200);
    expect(() => createRegistryProxy({ upstream: upstreamUrl, publicUrl: PUBLIC, tokenSecret: 'short', requestsPerMinute: 1 })).toThrow('token secret');
  });

  it('refuses every method that could send something, without contacting the registry', async () => {
    const before = seen.length;
    for (const method of ['PUT', 'POST', 'DELETE', 'PATCH']) {
      const response = await fetch(`${own}/pkg`, { method, body: 'secret workspace data' });
      expect(response.status).toBe(405);
    }
    expect(seen.length).toBe(before);
  });

  it('serves nothing but package metadata and tarballs', async () => {
    const before = seen.length;
    for (const path of [
      '/-/npm/v1/security/audits/quick',
      '/-/user/org.couchdb.user:someone',
      '/-/v1/search?text=x',
      '/pkg/1.0.0/extra',
      '/..%2f..%2fetc%2fpasswd',
      '/pkg/-/..%2fother.tgz',
      '/',
      `/${'a'.repeat(600)}`,
    ]) {
      expect((await fetch(own + path)).status, path).toBeGreaterThanOrEqual(404);
    }
    expect(seen.length).toBe(before);
  });

  it('does not follow a redirect from the registry, and passes a missing package on as missing', async () => {
    expect((await fetch(`${own}/moved`, { redirect: 'manual' })).status).toBe(502);
    expect(elsewhere).toEqual([]);
    expect((await fetch(`${own}/missing`)).status).toBe(404);
  });

  it('limits requests per sandbox, so one sandbox cannot use up what another needs', async () => {
    const greedy = sandbox();
    const statuses: number[] = [];
    for (let index = 0; index < 45; index += 1) statuses.push((await fetch(`${greedy}/pkg`)).status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(40);
    expect(statuses.at(-1)).toBe(429);
    expect((await fetch(`${sandbox()}/pkg`)).status).toBe(200);
  });

  it('runs a bounded number of requests at once per sandbox and makes the rest wait or refuses them', async () => {
    const busy = sandbox();
    const before = seen.length;
    const requests = Array.from({ length: 5 }, () => fetch(`${busy}/slow`).then((response) => response.status));
    // Two in progress, two waiting, the fifth refused. Another sandbox is not held up.
    expect(await requests[4]).toBe(429);
    await vi.waitFor(() => { expect(seen.length - before).toBe(2); });
    expect((await fetch(`${sandbox()}/pkg`)).status).toBe(200);
    expect(seen.filter((request) => request.url === '/slow')).toHaveLength(2);
    while (held.length > 0 || seen.filter((request) => request.url === '/slow').length < 4) {
      held.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(await Promise.all(requests.slice(0, 4))).toEqual([200, 200, 200, 200]);
  });

  it('frees the place of a sandbox that stops reading a download and goes away', async () => {
    const stalled = sandbox();
    const { port } = proxy.address() as AddressInfo;
    // Both places are taken by downloads nobody reads; then the connections are dropped.
    const sockets = await Promise.all(
      [1, 2].map(
        () =>
          new Promise<Socket>((resolve) => {
            const socket = connect(port, '127.0.0.1', () => {
              socket.write(`GET ${new URL(stalled).pathname}/big/-/big-1.0.0.tgz HTTP/1.1\r\nhost: mirror\r\n\r\n`);
              socket.once('data', () => {
                socket.pause();
                resolve(socket);
              });
            });
          }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    for (const socket of sockets) socket.destroy();
    expect((await fetch(`${stalled}/pkg`, { signal: AbortSignal.timeout(5000) })).status).toBe(200);
    expect((await fetch(`${stalled}/pkg`, { signal: AbortSignal.timeout(5000) })).status).toBe(200);
  });
});

describe('rewriting a stream without holding it', () => {
  it('replaces a match that is split across chunks, and leaves every other byte alone', () => {
    const from = '"https://registry.example/';
    const to = '"http://10.1.2.3:4873/c/token/';
    const text = `{"a":${from}one.tgz","b":"\u00e9\u4e2d","c":${from}two.tgz","d":"https://registry.exam"}`;
    const expected = text.replaceAll(from, to);
    const bytes = Buffer.from(text, 'utf8');
    for (const size of [1, 2, 3, 7, 25, 26, 27, bytes.length]) {
      const rewrite = replaceInStream(from, to);
      const out: Buffer[] = [];
      for (let start = 0; start < bytes.length; start += size) out.push(rewrite(bytes.subarray(start, start + size)));
      out.push(rewrite(null));
      expect(Buffer.concat(out).toString('utf8'), `chunks of ${size}`).toBe(expected);
    }
  });
});
