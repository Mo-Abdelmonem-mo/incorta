import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRegistryProxy } from '../../../../registry/proxy.mjs';

const listen = (server: Server): Promise<string> =>
  new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });
  });

describe('read-only package mirror', () => {
  const seen: Array<Pick<IncomingMessage, 'method' | 'url' | 'headers'>> = [];
  const elsewhere: string[] = [];
  let upstream: Server;
  let other: Server;
  let proxy: Server;
  let url = '';
  let upstreamUrl = '';
  const PUBLIC = 'http://10.1.2.3:4873';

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
      else if (request.url?.endsWith('.tgz') === true) response.end(Buffer.from([1, 2, 3]));
      else response.end(JSON.stringify({ name: 'pkg', versions: { '1.0.0': { dist: { tarball: `${upstreamUrl}/pkg/-/pkg-1.0.0.tgz` } } } }));
    });
    upstreamUrl = await listen(upstream);
    proxy = createRegistryProxy({ upstream: upstreamUrl, publicUrl: PUBLIC, requestsPerMinute: 40, log: () => undefined });
    url = await listen(proxy);
  });

  afterAll(() => {
    for (const server of [proxy, upstream, other]) server.close();
  });

  it('serves metadata with tarball links pointed back at itself, and tarballs unchanged', async () => {
    for (const path of ['/pkg', '/@scope%2fpkg', '/@scope/pkg']) {
      const metadata = await (await fetch(url + path, { headers: { authorization: 'Bearer token', cookie: 'a=b' } })).text();
      expect(metadata).toContain(`"tarball":"${PUBLIC}/pkg/-/pkg-1.0.0.tgz"`);
      expect(metadata).not.toContain(upstreamUrl);
    }
    const tarball = await fetch(`${url}/@scope/pkg/-/pkg-1.0.0.tgz?ignored=1`);
    expect([...new Uint8Array(await tarball.arrayBuffer())]).toEqual([1, 2, 3]);
    // Nothing the client sent beyond the path reaches the registry.
    expect(seen.map((request) => request.url)).toEqual(['/pkg', '/@scope%2fpkg', '/@scope/pkg', '/@scope/pkg/-/pkg-1.0.0.tgz']);
    expect(seen.every((request) => request.headers.authorization === undefined && request.headers.cookie === undefined)).toBe(true);
  });

  it('refuses every method that could send something, without contacting the registry', async () => {
    const before = seen.length;
    for (const method of ['PUT', 'POST', 'DELETE', 'PATCH']) {
      const response = await fetch(`${url}/pkg`, { method, body: 'secret workspace data' });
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
      expect((await fetch(url + path)).status, path).toBeGreaterThanOrEqual(404);
    }
    expect(seen.length).toBe(before);
  });

  it('does not follow a redirect from the registry, and passes a missing package on as missing', async () => {
    expect((await fetch(`${url}/moved`, { redirect: 'manual' })).status).toBe(502);
    expect(elsewhere).toEqual([]);
    expect((await fetch(`${url}/missing`)).status).toBe(404);
  });

  it('limits how many requests it forwards per minute', async () => {
    const statuses: number[] = [];
    for (let index = 0; index < 45; index += 1) statuses.push((await fetch(`${url}/pkg`)).status);
    expect(statuses.filter((status) => status === 429).length).toBeGreaterThanOrEqual(5);
    expect(statuses.at(-1)).toBe(429);
  });
});
