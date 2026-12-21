import { describe, expect, it } from 'vitest';
import {
  capabilityFromHost,
  downstreamResponseHeaders,
  hostOnlyCookie,
  isOriginFormTarget,
  newCapability,
  rewriteLocation,
  upstreamRequestHeaders,
} from './preview-host.js';
import { checkedEndpoint } from './preview-targets.js';

const BASE = 'preview.localhost';
const CAPABILITY = 'a'.repeat(40);

describe('preview capabilities', () => {
  it('are 160 random bits written as one valid DNS label', () => {
    const made = new Set(Array.from({ length: 200 }, newCapability));
    expect(made.size).toBe(200);
    for (const capability of made) expect(capability).toMatch(/^[0-9a-f]{40}$/);
  });

  it('are read only from a host that is exactly <capability>.<base domain>', () => {
    expect(capabilityFromHost(`${CAPABILITY}.${BASE}`, BASE)).toBe(CAPABILITY);
    expect(capabilityFromHost(`${CAPABILITY}.${BASE}:3002`, BASE)).toBe(CAPABILITY);
    expect(capabilityFromHost(`${CAPABILITY.toUpperCase()}.Preview.Localhost:3002`, BASE)).toBe(CAPABILITY);
    for (const host of [
      undefined,
      '',
      BASE,
      `.${BASE}`,
      CAPABILITY,
      `${CAPABILITY}.localhost`,
      `${CAPABILITY}.preview.example.com`,
      `${CAPABILITY}.${BASE}.example.com`,
      `${CAPABILITY}.x${BASE}`,
      `x.${CAPABILITY}.${BASE}`,
      `${CAPABILITY.slice(1)}.${BASE}`,
      `${CAPABILITY}g.${BASE}`,
      `${'g'.repeat(40)}.${BASE}`,
      `${CAPABILITY}.${BASE}:`,
      `${CAPABILITY}.${BASE}:80:80`,
      `${CAPABILITY}.${BASE}@evil.example`,
      `evil.example/${CAPABILITY}.${BASE}`,
      `127.0.0.1:3002`,
      `[::1]:3002`,
    ]) {
      expect([host, capabilityFromHost(host, BASE)]).toEqual([host, undefined]);
    }
  });
});

describe('request targets', () => {
  it('are accepted only as a path on this server', () => {
    for (const target of ['/', '/a/b?c=d', '/a//b', '/?next=http://other.example/']) expect([target, isOriginFormTarget(target)]).toEqual([target, true]);
    for (const target of [undefined, '', '*', 'http://other.example/', 'https://other.example/x', '//other.example/x', 'other.example:443', '/\\other.example']) {
      expect([target, isOriginFormTarget(target)]).toEqual([target, false]);
    }
  });
});

describe('headers passed to the sandbox', () => {
  it('carry nothing of the user, the gateway or the capability host name', () => {
    const host = `${CAPABILITY}.${BASE}:3002`;
    const sent = upstreamRequestHeaders(
      {
        host,
        cookie: 'incorta_session=canary-session',
        authorization: 'Bearer canary-token',
        'proxy-authorization': 'Basic canary',
        'x-forwarded-for': '10.0.0.1',
        'x-forwarded-host': host,
        'x-real-ip': '10.0.0.1',
        forwarded: `host=${host}`,
        via: '1.1 somewhere',
        referer: `http://${host}/page`,
        origin: `http://${host}`,
        connection: 'keep-alive, x-per-hop',
        'x-per-hop': 'secret',
        'keep-alive': 'timeout=5',
        'transfer-encoding': 'chunked',
        accept: 'text/html',
        'content-type': 'application/json',
        'x-app': 'kept',
      },
      host,
      '127.0.0.1:40123',
    );
    expect(sent).toEqual({
      host: '127.0.0.1:40123',
      origin: 'http://127.0.0.1:40123',
      accept: 'text/html',
      'content-type': 'application/json',
      'x-app': 'kept',
    });
    expect(JSON.stringify(sent)).not.toContain(CAPABILITY);
  });

  it('leave an origin that is not the preview itself as it was sent', () => {
    expect(upstreamRequestHeaders({ origin: 'null' }, `${CAPABILITY}.${BASE}`, '127.0.0.1:40123')['origin']).toBe('null');
  });
});

describe('headers passed to the browser', () => {
  const origin = `http://${CAPABILITY}.${BASE}:3002`;

  it('keep cookies on the one preview host', () => {
    expect(hostOnlyCookie('a=b; Domain=preview.localhost; Path=/; HttpOnly')).toBe('a=b; Path=/; HttpOnly');
    expect(hostOnlyCookie('a=b; path=/;domain=.localhost')).toBe('a=b; path=/');
    expect(hostOnlyCookie('a=b')).toBe('a=b');
  });

  it('point a redirect to the sandbox address back at the preview, and leave other redirects alone', () => {
    const upstream = '127.0.0.1:40123';
    expect(rewriteLocation('http://127.0.0.1:40123/next?x=1', upstream, origin)).toBe(`${origin}/next?x=1`);
    expect(rewriteLocation('http://localhost:40123', upstream, origin)).toBe(`${origin}/`);
    expect(rewriteLocation('//127.0.0.1:40123/a', upstream, origin)).toBe(`${origin}/a`);
    for (const other of ['/relative', 'next', 'https://example.com/', 'http://127.0.0.1:40124/', 'http://127.0.0.1:40123.example.com/']) {
      expect(rewriteLocation(other, upstream, origin)).toBe(other);
    }
  });

  it('drop per-connection and whole-host headers and never send a referrer onwards', () => {
    expect(
      downstreamResponseHeaders(
        {
          'content-type': 'text/html',
          connection: 'close',
          'transfer-encoding': 'chunked',
          'strict-transport-security': 'max-age=1; includeSubDomains',
          'alt-svc': 'h3=":443"',
          'set-cookie': ['a=b; Domain=localhost'],
          location: 'http://127.0.0.1:40123/x',
          'referrer-policy': 'unsafe-url',
        },
        '127.0.0.1:40123',
        origin,
      ),
    ).toEqual({ 'content-type': 'text/html', 'set-cookie': ['a=b'], location: `${origin}/x`, 'referrer-policy': 'no-referrer' });
  });
});

describe('the address the gateway connects to', () => {
  it('is a port on the one address sandbox ports are published on, and nothing else', () => {
    expect(checkedEndpoint('127.0.0.1:40123', '127.0.0.1')).toEqual({ host: '127.0.0.1', port: 40123 });
    for (const endpoint of ['127.0.0.2:40123', '10.0.0.5:8080', 'localhost:40123', 'example.com:80', '127.0.0.1', '127.0.0.1:0', '127.0.0.1:70000', '127.0.0.1:80/x', '[::1]:80', '']) {
      expect([endpoint, checkedEndpoint(endpoint, '127.0.0.1')]).toEqual([endpoint, undefined]);
    }
  });
});
