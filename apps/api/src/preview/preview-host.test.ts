import { describe, expect, it } from 'vitest';
import {
  capabilityFromHost,
  downstreamResponseHeaders,
  hostOnlyCookie,
  isOriginFormTarget,
  looksLikePublicSuffix,
  newCapability,
  previewDomainProblem,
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
  const APP = ['http://localhost:5173'];
  const FRAMED_BY_APP = 'frame-ancestors http://localhost:5173';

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
        APP,
      ),
    ).toEqual({
      'content-type': 'text/html',
      'set-cookie': ['a=b'],
      location: `${origin}/x`,
      'content-security-policy': [FRAMED_BY_APP],
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer',
    });
  });

  it('let the application, and nothing else, frame the page, whatever the sandbox says about framing', () => {
    const sent = downstreamResponseHeaders(
      {
        'x-frame-options': 'DENY',
        'content-security-policy': ["default-src 'self'; Frame-Ancestors *; img-src data:", "frame-ancestors 'none'", "script-src 'self', frame-ancestors https://evil.example; object-src 'none'"],
        'content-security-policy-report-only': "default-src 'none'",
        'cross-origin-resource-policy': 'cross-origin',
        'x-content-type-options': 'nosniff',
      },
      '127.0.0.1:40123',
      origin,
      ['https://app.example.com', 'https://other.example.com'],
    );
    expect(sent['x-frame-options']).toBeUndefined();
    // The page's own policy is kept, less its word on framing; the gateway's comes as a policy of its own, which can only narrow.
    expect(sent['content-security-policy']).toEqual([
      "default-src 'self'; img-src data:",
      "script-src 'self', object-src 'none'",
      'frame-ancestors https://app.example.com https://other.example.com',
    ]);
    expect(sent['content-security-policy-report-only']).toBe("default-src 'none'");
    expect(sent['cross-origin-resource-policy']).toBe('same-origin');
    // What the sandbox says about its content types is its own to say; the gateway adds nothing there.
    expect(sent['x-content-type-options']).toBe('nosniff');
    expect(downstreamResponseHeaders({}, '127.0.0.1:40123', origin, APP)['x-content-type-options']).toBeUndefined();
    // With no application origin known, nothing may frame it.
    expect(downstreamResponseHeaders({}, '127.0.0.1:40123', origin, [])['content-security-policy']).toEqual(["frame-ancestors 'none'"]);
  });

  it('never name the published port in a CORS answer the sandbox gave to its own address', () => {
    const upstream = '127.0.0.1:40123';
    expect(downstreamResponseHeaders({ 'access-control-allow-origin': `http://${upstream}` }, upstream, origin, APP)['access-control-allow-origin']).toBe(origin);
    for (const other of ['*', 'null', 'https://example.com', 'http://127.0.0.1:40124']) {
      expect(downstreamResponseHeaders({ 'access-control-allow-origin': other }, upstream, origin, APP)['access-control-allow-origin']).toBe(other);
    }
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

describe('the domain previews are served under', () => {
  const LOCAL = ['http://localhost:5173'];

  it('may be the default beside a local application: localhost is a public suffix of its own', () => {
    expect(previewDomainProblem('preview.localhost', LOCAL)).toBeUndefined();
    expect(previewDomainProblem('preview.localhost', ['https://workspace.example.com'])).toBeUndefined();
    expect(previewDomainProblem('previews.example.net', ['https://app.example.com'])).toBeUndefined();
    expect(previewDomainProblem('app-previews.com', ['https://app.com'])).toBeUndefined();
    // An application reached by address shares no domain with anything.
    expect(previewDomainProblem('previews.example.net', ['https://10.0.0.5:8443', 'https://[::1]'])).toBeUndefined();
  });

  it("is refused when it is, is under, or is above the application's host name", () => {
    expect(previewDomainProblem('localhost', LOCAL)).toMatch(/own host name/);
    expect(previewDomainProblem('app.example.com', ['https://app.example.com'])).toMatch(/own host name/);
    expect(previewDomainProblem('APP.example.com', ['https://app.example.com'])).toMatch(/own host name/);
    expect(previewDomainProblem('preview.app.example.com', ['https://app.example.com'])).toMatch(/under the application/);
    expect(previewDomainProblem('preview.example.com', ['https://example.com'])).toMatch(/under the application/);
    expect(previewDomainProblem('example.com', ['https://app.example.com'])).toMatch(/is under it/);
    expect(previewDomainProblem('localhost', ['https://app.localhost'])).toMatch(/is under it/);
    // Any one of several application origins is enough.
    expect(previewDomainProblem('previews.example.net', ['https://app.example.com', 'https://app.example.net'])).toMatch(/same registrable domain/);
    // The override is for a shared public suffix only: it does not excuse any of these.
    for (const [base, app] of [['app.example.co.uk', 'https://app.example.co.uk'], ['p.app.example.co.uk', 'https://app.example.co.uk'], ['example.co.uk', 'https://app.example.co.uk']] as const) {
      expect([base, previewDomainProblem(base, [app], true)]).not.toEqual([base, undefined]);
    }
  });

  it('is refused on the same registrable domain as the application: a page there could plant a cookie for it', () => {
    expect(previewDomainProblem('preview.example.com', ['https://app.example.com'])).toMatch(/same registrable domain .*last two labels/);
    expect(previewDomainProblem('a.b.preview.example.com', ['https://x.y.example.com:8443'])).toMatch(/same registrable domain/);
    // Not the same domain: only the same top-level one.
    expect(previewDomainProblem('example-previews.com', ['https://app.example.com'])).toBeUndefined();
  });

  it('says when the shared ending looks like a public suffix, and then compares one label more', () => {
    expect(looksLikePublicSuffix('co', 'uk')).toBe(true);
    expect(looksLikePublicSuffix('github', 'io')).toBe(true);
    expect(looksLikePublicSuffix('example', 'com')).toBe(false);
    expect(looksLikePublicSuffix('co', 'com')).toBe(false);
    // Refused until the operator says that the ending is a public suffix: it is never assumed.
    expect(previewDomainProblem('acme-previews.co.uk', ['https://app.acme.co.uk'])).toMatch(/public suffix.*separate registrable domain.*PREVIEW_BASE_DOMAIN_SHARES_PUBLIC_SUFFIX/);
    expect(previewDomainProblem('acme-previews.co.uk', ['https://app.acme.co.uk'], true)).toBeUndefined();
    expect(previewDomainProblem('acme-previews.github.io', ['https://acme.github.io'], true)).toBeUndefined();
    // The setting cannot be used to put previews beside the application on an ordinary domain.
    expect(previewDomainProblem('preview.example.com', ['https://app.example.com'], true)).toMatch(/does not apply/);
    expect(previewDomainProblem('a.preview.example.com', ['https://b.app.example.com'], true)).toMatch(/does not apply/);
    // Still one registrable domain, with or without the override.
    expect(previewDomainProblem('preview.acme.co.uk', ['https://app.acme.co.uk'])).toMatch(/separate registrable domain/);
    expect(previewDomainProblem('preview.acme.co.uk', ['https://app.acme.co.uk'], true)).toMatch(/last three labels/);
    expect(previewDomainProblem('co.uk', ['https://app.acme.co.uk'], true)).not.toBeUndefined();
  });

  it('is a name, and its problem is told without repeating a configured value', () => {
    expect(previewDomainProblem('10.0.0.5', LOCAL)).toMatch(/DNS name/);
    const problem = previewDomainProblem('preview.secret-name.example', ['https://app.secret-name.example']) ?? '';
    expect(problem).not.toBe('');
    expect(problem).not.toContain('secret-name');
  });
});
