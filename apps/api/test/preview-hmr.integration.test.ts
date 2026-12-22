import { type IncomingHttpHeaders, request as httpRequest } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { OpenSandboxSession } from '../src/sandbox/opensandbox-session.js';
import { resetTestData, startApi, type TestApi, testConfig, TestUser, until } from './support/backend.js';
import { sandboxes, sh } from './support/sandbox.js';
import { ScriptedRunner } from './support/scripted-runner.js';

interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}
interface HotMessage {
  type: string;
  updates?: Array<{ type: string; path: string }>;
  path?: string;
}

/** The version this repository's own web app is built with (`pnpm-lock.yaml`). */
const VITE_VERSION = '8.4.4';
const APP = '/workspace/hmr-app';

/**
 * A real development server with hot reload, in a real sandbox, reached the only way a browser
 * can reach it: through the preview gateway, under a capability host name.
 *
 * No agent runs. The project is written and started with shell commands, as an agent's own
 * commands would, and Vite is installed through the package mirror (`pnpm infra:up`), which
 * fetches it from the public registry. Nothing is sent to a model provider.
 *
 * What a browser does is done here by hand, with Node's HTTP client and `ws`: Node does not
 * resolve `*.preview.localhost`, so the address is loopback and the host name a header.
 */
describe('a development server with hot reload, through the preview gateway', () => {
  const config = testConfig();
  let api: TestApi;
  let user: TestUser;
  let sandbox: OpenSandboxSession;
  let chatId: string;
  /** `<capability>.preview.localhost:<gateway port>` */
  let host: string;
  let gatewayPort: number;
  /** `127.0.0.1:<published port>`: what the gateway connects to, and what the browser must never be told. */
  let published: string;

  const ask = (path: string, headers: Record<string, string> = {}, method = 'GET'): Promise<Answer> =>
    new Promise((resolve, reject) => {
      const request = httpRequest({ host: '127.0.0.1', port: gatewayPort, method, path, setHost: false, headers: { host, ...headers }, agent: false });
      request.on('error', reject);
      request.on('response', (response) => {
        const parts: Buffer[] = [];
        response.on('data', (part: Buffer) => parts.push(part));
        response.on('end', () => {
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(parts).toString('utf8') });
        });
        response.on('error', reject);
      });
      request.end();
    });

  /** Opens the hot-reload socket and resolves with it, or with the status it was refused with. */
  const hotSocket = (query: string, headers: Record<string, string>, messages: HotMessage[] = []): Promise<WebSocket | number> =>
    new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${String(gatewayPort)}/${query}`, 'vite-hmr', { headers: { host, ...headers } });
      socket.on('message', (data: Buffer) => messages.push(JSON.parse(data.toString('utf8')) as HotMessage));
      socket.once('open', () => {
        resolve(socket);
      });
      socket.once('unexpected-response', (_request, response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      socket.once('error', (error) => {
        if (!/Unexpected server response/.test(error.message)) reject(error);
      });
    });

  beforeAll(async () => {
    if (config.sandbox.packageRegistry === undefined) throw new Error('PACKAGE_REGISTRY_URL is not set. Run `pnpm setup:env` and `pnpm infra:up`.');
    await resetTestData(config);
    api = await startApi(config, new ScriptedRunner());
    user = await TestUser.signIn(api.url);
    sandbox = await sandboxes.create({ allowedHosts: [] });
    chatId = (await user.createChat()).id;
    await api.database.query('update chats set sandbox_id = $2 where id = $1', [chatId, sandbox.id]);

    // A project as `npm create vite` leaves it, with no configuration file: Vite's defaults.
    const started = Date.now();
    const installed = await sh(
      sandbox,
      [
        `mkdir -p ${APP}/src && cd ${APP}`,
        `printf '%s' '{"name":"hmr-app","private":true,"type":"module","devDependencies":{"vite":"${VITE_VERSION}"}}' > package.json`,
        `printf '%s\\n' '<!doctype html><html><head><title>hmr</title></head><body><h1 id="title">first</h1><script type="module" src="/src/main.js"></script></body></html>' > index.html`,
        `printf '%s\\n' 'export const version = 1;' 'if (import.meta.hot) import.meta.hot.accept();' > src/main.js`,
        'npm install --no-audit --no-fund 2>&1 | tail -3',
        'node_modules/.bin/vite --version',
      ].join(' && '),
    );
    expect(installed).toContain(`vite/${VITE_VERSION}`);
    console.info(`[preview-hmr] vite ${VITE_VERSION} installed through the mirror in ${String(Math.round((Date.now() - started) / 1000))} s`);

    await sh(sandbox, `cd ${APP} && nohup node_modules/.bin/vite --host 0.0.0.0 --port 8080 --strictPort >/tmp/vite.log 2>&1 </dev/null &`);
    await until(async () => (await user.json<{ previewLive: boolean }>('GET', `/chats/${chatId}/sandbox`)).previewLive, 60_000);

    const session = await user.json<{ url: string }>('POST', `/chats/${chatId}/preview-session`);
    host = new URL(session.url).host;
    gatewayPort = Number(new URL(session.url).port);
    published = new URL((await sandboxes.inspect(sandbox.id))?.previewUrl ?? '').host;
  }, 420_000);

  afterAll(async () => {
    await sandbox.destroy().catch(() => undefined);
    await api.close();
  });

  it("serves the page, Vite's client and a module, framed by the application only and without naming the published port", async () => {
    const page = await ask('/');
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toMatch(/^text\/html/);
    expect(page.body).toContain('<script type="module" src="/@vite/client"></script>');
    expect(page.headers['content-security-policy']).toBe(`frame-ancestors ${config.webOrigins.join(' ')}`);
    expect(page.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(page.headers['x-frame-options']).toBeUndefined();

    const client = await ask('/@vite/client');
    expect(client.status).toBe(200);
    expect(client.headers['content-type']).toMatch(/^text\/javascript/);
    expect(client.body).toContain('vite-hmr');
    const module = await ask('/src/main.js');
    expect([module.status, module.headers['content-type']]).toEqual([200, 'text/javascript']);
    expect(module.body).toContain('export const version = 1;');

    // Vite refuses a Host it does not know. The gateway sends the sandbox its own address as the
    // Host, and an address is always allowed: nothing has to be set in `server.allowedHosts`.
    expect(published.split(':')[0]).toBe(config.preview.upstreamHost);
    for (const answer of [page, client, module]) {
      expect(JSON.stringify(answer.headers)).not.toContain(published);
      expect(answer.body).not.toContain(published);
    }
    // The published port itself gives a caller that is not the gateway nothing of the page.
    await expect(fetch(`http://${published}/`, { signal: AbortSignal.timeout(15_000) }).then((response) => response.text())).rejects.toThrow();
  });

  it('is only loadable by a frame that keeps its origin: Vite gives the opaque origin of a frame without it no CORS answer', async () => {
    // A frame with `allow-same-origin`: the page asks its own origin, which needs no CORS answer.
    // A browser sends no Origin on such a GET, and sends the page's own on a module request made with `crossorigin`.
    const plain = await ask('/src/main.js');
    expect([plain.status, plain.headers['access-control-allow-origin']]).toEqual([200, undefined]);
    const own = await ask('/src/main.js', { origin: `http://${host}` });
    // Vite's default allows origins on localhost and loopback, and the gateway showed it its own address; the browser gets its own origin back.
    // With Docker on native Linux that address is the docker0 one, which Vite does not name; nor does it have to for the page's own origin.
    expect([own.status, own.headers['access-control-allow-origin']]).toEqual([200, config.preview.upstreamHost.startsWith('127.') ? `http://${host}` : undefined]);
    expect(JSON.stringify(own.headers)).not.toContain(published);

    // A frame without `allow-same-origin`: every request for the page's own files is a cross-origin
    // one from `null`. The module comes back without `Access-Control-Allow-Origin`, and a browser
    // discards a module script that does: `/@vite/client` and the entry module never run.
    for (const path of ['/@vite/client', '/src/main.js']) {
      const opaque = await ask(path, { origin: 'null' });
      expect([path, opaque.status, opaque.headers['access-control-allow-origin']]).toEqual([path, 200, undefined]);
    }
    // The gateway does not answer for it either: any sandboxed document on any site asks from `null`.
    const preflight = await ask('/src/main.js', { origin: 'null', 'access-control-request-method': 'GET' }, 'OPTIONS');
    expect(preflight.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('carries the hot-reload socket, and an edit in the sandbox reaches the page as an update', async () => {
    const token = /wsToken\s*=\s*"([^"]+)"/.exec((await ask('/@vite/client')).body)?.[1] ?? '';
    expect(token).not.toBe('');
    const origin = `http://${host}`;

    // As a browser opens it: with the page's origin, and the token Vite wrote into its client.
    const messages: HotMessage[] = [];
    const socket = await hotSocket(`?token=${token}`, { origin }, messages);
    if (typeof socket === 'number') throw new Error(`The hot-reload socket was refused with ${String(socket)}.`);
    try {
      await until(() => messages.length > 0, 10_000);
      expect(messages[0]).toEqual({ type: 'connected' });
      // Vite, not the gateway, refuses a page that does not hold the token; the gateway reports a socket the sandbox did not open as 502.
      expect(await hotSocket('', { origin })).toBe(502);
      expect(await hotSocket('?token=wrong', { origin })).toBe(502);

      // The module is in Vite's graph only once a page has asked for it.
      expect((await ask('/src/main.js')).status).toBe(200);
      await sh(sandbox, `printf '%s\\n' 'export const version = 2;' 'if (import.meta.hot) import.meta.hot.accept();' > ${APP}/src/main.js`);
      await until(() => messages.some((message) => message.type === 'update'), 30_000);
      const update = messages.find((message) => message.type === 'update');
      expect(update?.updates?.map((one) => [one.type, one.path])).toEqual([['js-update', '/src/main.js']]);
      expect((await ask('/src/main.js')).body).toContain('export const version = 2;');

      // A change to the page itself reloads it.
      await sh(sandbox, `sed -i 's/first/second/' ${APP}/index.html`);
      await until(() => messages.some((message) => message.type === 'full-reload'), 30_000);
      expect((await ask('/')).body).toContain('<h1 id="title">second</h1>');
      expect(JSON.stringify(messages)).not.toContain(published);
    } finally {
      socket.close();
    }
  });

  it('closes the hot-reload socket and stops serving when the owner signs out', async () => {
    const token = /wsToken\s*=\s*"([^"]+)"/.exec((await ask('/@vite/client')).body)?.[1] ?? '';
    const socket = await hotSocket(`?token=${token}`, { origin: `http://${host}` });
    if (typeof socket === 'number') throw new Error(`The hot-reload socket was refused with ${String(socket)}.`);
    let closed = false;
    socket.once('close', () => {
      closed = true;
    });
    const started = Date.now();
    expect((await user.request('POST', '/session/sign-out')).status).toBe(204);
    await until(() => closed, 6000);
    await until(async () => (await ask('/')).status === 404, 6000);
    expect(Date.now() - started).toBeLessThan(4000);
  });
});
