import { createServer, type IncomingHttpHeaders, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { PreviewGateway } from '../src/preview/preview-gateway.js';
import { PreviewTargets } from '../src/preview/preview-targets.js';
import { OpenSandboxService } from '../src/sandbox/opensandbox.service.js';
import { resetTestData, startApi, type TestApi, testConfig, TestUser, until } from './support/backend.js';
import { ScriptedRunner } from './support/scripted-runner.js';

interface PreviewSession {
  url: string;
  expiresAt: string;
}
interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}
interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  raw: string;
}

const BASE_DOMAIN = 'preview.localhost';

/**
 * The preview gateway of the real application, with a local server standing in for a sandbox's
 * published port. Only "which address is this sandbox's port published on" is replaced: the
 * capability, the session, the account, the chat and the address check are the real ones.
 */
describe('the preview gateway', () => {
  const config = testConfig();
  let api: TestApi;
  let gateway: PreviewGateway;
  let sandbox: Server;
  let sandboxSockets: WebSocketServer;
  let sandboxHost: string;
  /** Every request and upgrade the stand-in sandbox received. */
  const seen: Seen[] = [];
  /** Where each stand-in sandbox id is "published". */
  const published = new Map<string, string>();

  /** One raw request to the gateway. Node does not resolve `*.preview.localhost`, so the Host header is set by hand. */
  const ask = (host: string | undefined, path = '/', options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Answer> =>
    new Promise((resolve, reject) => {
      const request = httpRequest({
        host: '127.0.0.1',
        port: gateway.port,
        method: options.method ?? 'GET',
        path,
        setHost: false,
        headers: { ...(host === undefined ? {} : { host }), ...options.headers },
        agent: false,
      });
      request.on('error', reject);
      request.on('response', (response) => {
        const parts: Buffer[] = [];
        response.on('data', (part: Buffer) => parts.push(part));
        response.on('end', () => {
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(parts).toString('utf8') });
        });
        response.on('error', reject);
      });
      // What a CONNECT is answered with, whatever the status.
      request.on('connect', (response, socket) => {
        socket.destroy();
        resolve({ status: response.statusCode ?? 0, headers: response.headers, body: '' });
      });
      request.end(options.body);
    });

  const hostOf = (session: PreviewSession): string => new URL(session.url).host;
  const openPreview = (user: TestUser, chatId: string): Promise<PreviewSession> => user.json('POST', `/chats/${chatId}/preview-session`);

  /** A new user with a chat whose (stand-in) sandbox is serving, and a preview address for it. */
  async function served(): Promise<{ user: TestUser; chatId: string; userId: string; host: string; session: PreviewSession }> {
    const user = await TestUser.signIn(api.url);
    const chatId = (await user.createChat()).id;
    const sandboxId = `stand-in-${chatId}`;
    published.set(sandboxId, sandboxHost);
    const owner = await api.database.query<{ owner_id: string }>('update chats set sandbox_id = $2 where id = $1 returning owner_id', [chatId, sandboxId]);
    const session = await openPreview(user, chatId);
    return { user, chatId, userId: owner.rows[0]?.owner_id ?? '', host: hostOf(session), session };
  }

  beforeAll(async () => {
    await resetTestData(config);
    api = await startApi(config, new ScriptedRunner());
    gateway = api.app.get(PreviewGateway);
    // Checked against the database on every request, so the tests below need not wait.
    gateway.authorizationCacheMs = 0;
    gateway.targetCacheMs = 0;

    sandbox = createServer((request, response) => {
      seen.push({ method: request.method ?? '', url: request.url ?? '', headers: request.headers, raw: request.rawHeaders.join('\n') });
      const own = `http://${request.headers.host ?? ''}`;
      if (request.url === '/') {
        response.writeHead(200, { 'content-type': 'text/html' }).end('<h1>preview home</h1>');
      } else if (request.url === '/assets/app.js?v=1') {
        response.writeHead(200, { 'content-type': 'text/javascript' }).end('console.log("asset")');
      } else if (request.url === '/to-self') {
        response.writeHead(302, { location: `${own}/landed?x=1` }).end();
      } else if (request.url === '/to-elsewhere') {
        response.writeHead(302, { location: 'https://example.com/elsewhere' }).end();
      } else if (request.url === '/cookie') {
        response.writeHead(200, { 'set-cookie': [`a=b; Domain=${BASE_DOMAIN}; Path=/`], 'strict-transport-security': 'max-age=1000' }).end('cookie');
      } else if (request.url === '/echo') {
        response.writeHead(200, { 'content-type': 'application/octet-stream' });
        request.pipe(response);
      } else {
        response.writeHead(404).end('no such page in the sandbox');
      }
    });
    sandboxSockets = new WebSocketServer({ server: sandbox });
    sandboxSockets.on('connection', (socket, request) => {
      seen.push({ method: 'UPGRADE', url: request.url ?? '', headers: request.headers, raw: request.rawHeaders.join('\n') });
      socket.on('message', (data, isBinary) => {
        socket.send(isBinary || !Buffer.isBuffer(data) ? data : `echo:${data.toString('utf8')}`);
      });
    });
    await new Promise<void>((resolve) => sandbox.listen(0, '127.0.0.1', resolve));
    sandboxHost = `127.0.0.1:${String((sandbox.address() as AddressInfo).port)}`;

    vi.spyOn(api.app.get(PreviewTargets), 'endpoint').mockImplementation((sandboxId) => Promise.resolve(published.get(sandboxId)));
    // Deleting a chat releases its sandbox; there is no sandbox server behind these tests.
    vi.spyOn(api.app.get(OpenSandboxService), 'destroy').mockResolvedValue(undefined);
  });

  afterEach(() => {
    seen.length = 0;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await api.close();
    sandboxSockets.close();
    sandbox.closeAllConnections();
    await new Promise((resolve) => sandbox.close(resolve));
  });

  it('listens on its own port, apart from the application', () => {
    expect(gateway.port).toBeGreaterThan(0);
    expect(String(gateway.port)).not.toBe(new URL(api.url).port);
  });

  it('gives the owner an address whose host name is the capability, and serves the page, an asset and a body through it', async () => {
    const { session, host, user, chatId } = await served();
    const url = new URL(session.url);
    expect(url.protocol).toBe('http:');
    expect(url.hostname).toMatch(/^[0-9a-f]{40}\.preview\.localhost$/);
    expect(url.port).toBe(String(gateway.port));
    // Nothing that authorizes is in the path or the query.
    expect([url.pathname, url.search, url.username, url.password]).toEqual(['/', '', '', '']);
    const lifetime = new Date(session.expiresAt).getTime() - Date.now();
    expect(lifetime).toBeGreaterThan(5 * 60 * 1000);
    expect(lifetime).toBeLessThanOrEqual(10 * 60 * 1000);

    const page = await ask(host);
    expect([page.status, page.body]).toEqual([200, '<h1>preview home</h1>']);
    expect(page.headers['referrer-policy']).toBe('no-referrer');
    expect(page.headers['access-control-allow-origin']).toBeUndefined();
    const asset = await ask(host, '/assets/app.js?v=1');
    expect([asset.status, asset.headers['content-type'], asset.body]).toEqual([200, 'text/javascript', 'console.log("asset")']);
    const body = 'x'.repeat(200_000);
    const echoed = await ask(host, '/echo', { method: 'POST', headers: { 'content-type': 'text/plain', 'content-length': String(body.length) }, body });
    expect([echoed.status, echoed.body.length]).toEqual([200, body.length]);
    // The sandbox's own answers pass through as they are.
    expect((await ask(host, '/missing')).body).toBe('no such page in the sandbox');
    expect(seen.map((request) => `${request.method} ${request.url}`)).toEqual(['GET /', 'GET /assets/app.js?v=1', 'POST /echo', 'GET /missing']);

    // Asking again while the preview is open keeps the same address and gives it more time.
    const again = await openPreview(user, chatId);
    expect(again.url).toBe(session.url);
  });

  it('carries a WebSocket both ways', async () => {
    const { host } = await served();
    const socket = new WebSocket(`ws://127.0.0.1:${String(gateway.port)}/hmr?token=abc`, { headers: { host } });
    const messages: string[] = [];
    socket.on('message', (data: Buffer) => messages.push(data.toString()));
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    socket.send('one');
    socket.send('two');
    await until(() => messages.length === 2);
    expect(messages).toEqual(['echo:one', 'echo:two']);
    expect(seen.find((request) => request.method === 'UPGRADE')?.url).toBe('/hmr?token=abc');
    socket.close();
  });

  it('never shows the sandbox the session cookie, an authorization header, forwarding headers or the capability host name', async () => {
    const { host, session } = await served();
    const capability = new URL(session.url).hostname.split('.')[0] ?? '';
    const headers = {
      cookie: 'incorta_session=canary-preview-session-cookie; other=1',
      authorization: 'Bearer canary-preview-authorization',
      'proxy-authorization': 'Basic canary-preview-proxy',
      'x-forwarded-for': '203.0.113.7',
      'x-forwarded-host': host,
      forwarded: `host=${host}`,
      origin: `http://${host}`,
      referer: `http://${host}/somewhere`,
      'x-harmless': 'kept',
    };
    expect((await ask(host, '/', { headers })).status).toBe(200);
    const socket = new WebSocket(`ws://127.0.0.1:${String(gateway.port)}/hmr`, { headers: { ...headers, host } });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    socket.close();

    expect(seen.map((request) => request.method)).toEqual(['GET', 'UPGRADE']);
    for (const request of seen) {
      expect(request.headers.host).toBe(sandboxHost);
      expect(request.headers['x-harmless']).toBe('kept');
      expect(request.headers.origin).toBe(`http://${sandboxHost}`);
      for (const name of ['cookie', 'authorization', 'proxy-authorization', 'x-forwarded-for', 'x-forwarded-host', 'forwarded', 'referer']) {
        expect([name, request.headers[name]]).toEqual([name, undefined]);
      }
      // Not under any header name, in any spelling.
      expect(request.raw.toLowerCase()).not.toContain(capability);
      expect(request.raw).not.toContain('canary-');
      expect(request.raw.toLowerCase()).not.toContain(BASE_DOMAIN);
    }
  });

  it('points a redirect to the sandbox address back at the preview and does not follow redirects', async () => {
    const { host } = await served();
    const self = await ask(host, '/to-self');
    expect([self.status, self.headers.location]).toEqual([302, `http://${host}/landed?x=1`]);
    const elsewhere = await ask(host, '/to-elsewhere');
    expect([elsewhere.status, elsewhere.headers.location]).toEqual([302, 'https://example.com/elsewhere']);
    // One request each: the gateway fetched neither destination.
    expect(seen.map((request) => request.url)).toEqual(['/to-self', '/to-elsewhere']);

    const cookie = await ask(host, '/cookie');
    expect(cookie.headers['set-cookie']).toEqual(['a=b; Path=/']);
    expect(cookie.headers['strict-transport-security']).toBeUndefined();
  });

  it('answers 404, with nothing else, to an unknown, malformed or foreign host', async () => {
    const { host } = await served();
    const capability = host.split('.')[0] ?? '';
    const port = String(gateway.port);
    // No Host header at all is refused by the HTTP server itself, before the gateway is asked.
    const hostless = await ask(undefined);
    expect([hostless.status, hostless.body]).toEqual([400, '']);
    for (const other of [
      `127.0.0.1:${port}`,
      `localhost:${port}`,
      `${BASE_DOMAIN}:${port}`,
      `${'0'.repeat(40)}.${BASE_DOMAIN}:${port}`,
      // The right capability under another domain.
      `${capability}.preview.example.com:${port}`,
      `${capability}.localhost:${port}`,
      `${capability}.${BASE_DOMAIN}.example.com:${port}`,
      `x.${capability}.${BASE_DOMAIN}:${port}`,
      capability,
    ]) {
      const answer = await ask(other, '/', { headers: { origin: 'http://localhost:5173' } });
      expect([other, answer.status, answer.body]).toEqual([other, 404, 'Not Found']);
      expect(Object.keys(answer.headers).filter((name) => name.startsWith('access-control'))).toEqual([]);
      expect(answer.headers['cache-control']).toBe('no-store');
    }
    expect(seen).toEqual([]);
    // The same goes for a WebSocket.
    const socket = new WebSocket(`ws://127.0.0.1:${port}/hmr`, { headers: { host: `${'0'.repeat(40)}.${BASE_DOMAIN}` } });
    const refused = await new Promise<number>((resolve, reject) => {
      socket.once('unexpected-response', (_request, response) => {
        resolve(response.statusCode ?? 0);
      });
      socket.once('open', () => {
        reject(new Error('The socket was opened.'));
      });
      socket.once('error', ignoreError);
    });
    expect(refused).toBe(404);
    expect(seen).toEqual([]);
  });

  it('is not an open proxy: absolute URLs, //host targets and CONNECT are refused whatever the capability', async () => {
    const { host } = await served();
    for (const target of [`http://${sandboxHost}/`, 'http://example.com/', '//example.com/', `//${sandboxHost}/`, '/\\example.com/']) {
      const answer = await ask(host, target);
      expect([target, answer.status]).toEqual([target, 400]);
    }
    const tunnel = await ask(host, sandboxHost, { method: 'CONNECT' });
    expect(tunnel.status).toBe(405);
    expect(seen).toEqual([]);
  });

  it('gives no preview address for a chat of another user, or without a session', async () => {
    const { chatId } = await served();
    const mallory = await TestUser.signIn(api.url);
    const refused = await mallory.request('POST', `/chats/${chatId}/preview-session`);
    expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([404, 'chat_not_found']);
    const missing = await mallory.request('POST', '/chats/00000000-0000-4000-8000-000000000000/preview-session');
    expect(missing.status).toBe(404);
    const anonymous = await fetch(`${api.url}/api/chats/${chatId}/preview-session`, { method: 'POST' });
    expect(anonymous.status).toBe(401);
    // A page of another site cannot ask on the user's behalf either.
    const crossSite = await mallory.request('POST', `/chats/${(await mallory.createChat()).id}/preview-session`, undefined, { origin: `http://x.${BASE_DOMAIN}:3002` });
    expect(crossSite.status).toBe(403);
  });

  it('stops serving once the owner signs out', async () => {
    const { user, host } = await served();
    expect((await ask(host)).status).toBe(200);
    expect((await user.request('POST', '/session/sign-out')).status).toBe(204);
    expect((await ask(host)).status).toBe(404);
  });

  it('stops serving within moments of a sign-out when answers are reused as they are in the product', async () => {
    const { user, host } = await served();
    gateway.authorizationCacheMs = 2000;
    try {
      expect((await ask(host)).status).toBe(200);
      await user.request('POST', '/session/sign-out');
      const started = Date.now();
      await until(async () => (await ask(host)).status === 404, 5000);
      expect(Date.now() - started).toBeLessThan(3500);
    } finally {
      gateway.authorizationCacheMs = 0;
    }
  });

  it("stops serving once the account's sessions are revoked, and a new session does not revive the old address", async () => {
    const { userId, host, chatId } = await served();
    expect((await ask(host)).status).toBe(200);
    await api.database.query('delete from auth_sessions where user_id = $1', [userId]);
    expect((await ask(host, '/assets/app.js?v=1')).status).toBe(404);
    // Signed in again, in another session: the old capability stays dead.
    await api.database.query(`insert into auth_sessions (token_hash, user_id, expires_at) values ($1, $2, now() + interval '1 hour')`, [Buffer.from('another session'), userId]);
    expect((await ask(host)).status).toBe(404);
    expect((await api.database.query('select 1 from chats where id = $1', [chatId])).rowCount).toBe(1);
  });

  it('stops serving once the account is disabled, and once the session has run out', async () => {
    const disabled = await served();
    expect((await ask(disabled.host)).status).toBe(200);
    await api.database.query('update users set disabled_at = now() where id = $1', [disabled.userId]);
    expect((await ask(disabled.host)).status).toBe(404);

    const lapsed = await served();
    await api.database.query(`update auth_sessions set expires_at = now() - interval '1 second' where user_id = $1`, [lapsed.userId]);
    expect((await ask(lapsed.host)).status).toBe(404);
  });

  it('stops serving once the chat is deleted or belongs to someone else', async () => {
    const deleted = await served();
    expect((await ask(deleted.host)).status).toBe(200);
    expect((await deleted.user.request('DELETE', `/chats/${deleted.chatId}`)).status).toBe(204);
    expect((await ask(deleted.host)).status).toBe(404);

    const moved = await served();
    const other = await served();
    await api.database.query('update chats set owner_id = $2 where id = $1', [moved.chatId, other.userId]);
    expect((await ask(moved.host)).status).toBe(404);
  });

  it('stops serving when the capability runs out, and closes what was open under it', async () => {
    const { host } = await served();
    const socket = new WebSocket(`ws://127.0.0.1:${String(gateway.port)}/hmr`, { headers: { host } });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    const closed = new Promise<void>((resolve) => socket.once('close', () => { resolve(); }));
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now + 11 * 60 * 1000);
    try {
      expect((await ask(host)).status).toBe(404);
      await closed;
    } finally {
      clock.mockRestore();
    }
    // Still gone with the clock back: an expired capability is forgotten, not paused.
    expect((await ask(host)).status).toBe(404);
  });

  it('closes an open WebSocket soon after the session ends, without another request', async () => {
    const { user, host } = await served();
    const socket = new WebSocket(`ws://127.0.0.1:${String(gateway.port)}/hmr`, { headers: { host } });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    let closed = false;
    socket.once('close', () => {
      closed = true;
    });
    await user.request('POST', '/session/sign-out');
    await until(() => closed, 5000);
  });

  it('connects only to a port on the address sandboxes are published on', async () => {
    for (const endpoint of ['127.0.0.2:80', '10.0.0.1:80', 'example.com:80', `localhost:${sandboxHost.split(':')[1] ?? ''}`, `${sandboxHost}/x`]) {
      const { host, chatId } = await served();
      published.set(`stand-in-${chatId}`, endpoint);
      const answer = await ask(host);
      expect([endpoint, answer.status]).toEqual([endpoint, 503]);
    }
    expect(seen).toEqual([]);
    // The configuration refuses a public address for it outright.
    expect(() => testConfig({ OPENSANDBOX_ENDPOINT_HOST: '8.8.8.8' })).toThrow();
    expect(() => testConfig({ OPENSANDBOX_ENDPOINT_HOST: 'example.com' })).toThrow();
    expect(testConfig().preview.upstreamHost).toBe('127.0.0.1');
  });

  it('shows the owner a plain page when the chat has no sandbox or nothing is listening', async () => {
    const user = await TestUser.signIn(api.url);
    const chatId = (await user.createChat()).id;
    const none = await ask(hostOf(await openPreview(user, chatId)));
    expect(none.status).toBe(503);
    expect(none.body).toContain('Nothing is being served on port 8080 yet');
    expect(none.body).not.toContain('<script');
    expect(none.headers['cache-control']).toBe('no-store');
    expect(none.headers['x-content-type-options']).toBe('nosniff');

    // A published port with nothing behind it.
    const closedPort = await new Promise<number>((resolve) => {
      const probe = createServer();
      probe.listen(0, '127.0.0.1', () => {
        const { port } = probe.address() as AddressInfo;
        probe.close(() => {
          resolve(port);
        });
      });
    });
    const quiet = await served();
    published.set(`stand-in-${quiet.chatId}`, `127.0.0.1:${String(closedPort)}`);
    const refused = await ask(quiet.host);
    expect(refused.status).toBe(502);
    expect(refused.body).toContain('Nothing is being served on port 8080 yet');
  });

  it('no longer tells the browser where the sandbox port is published', async () => {
    const { user, chatId, session } = await served();
    const inspect = vi
      .spyOn(api.app.get(OpenSandboxService), 'inspect')
      // Whatever else the service reports about a sandbox, this is the part that names the address.
      .mockResolvedValue({ state: 'Running', previewUrl: `http://${sandboxHost}/`, expiresAt: null } as Awaited<ReturnType<OpenSandboxService['inspect']>>);
    try {
      const response = await user.request('GET', `/chats/${chatId}/sandbox`);
      const text = await response.text();
      expect(JSON.parse(text)).toMatchObject({ status: 'ready', previewLive: true });
      expect(text).not.toContain('previewUrl');
      expect(text).not.toContain('127.0.0.1');
      expect(text).not.toContain(sandboxHost.split(':')[1]);
    } finally {
      inspect.mockRestore();
    }
    expect(session.url).not.toContain('127.0.0.1');
    expect(session.url).not.toContain(sandboxHost.split(':')[1]);
    // Nor do the logs name a capability.
    expect(api.logs.join('\n')).not.toContain(new URL(session.url).hostname.split('.')[0]);
  });
});

function ignoreError(): void {
  // The refusal is read from the response; the error that follows it says nothing more.
}
