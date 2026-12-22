import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Sessions } from '../../src/auth/principal.js';
import { Database } from '../../src/database/database.js';
import { PreviewGateway } from '../../src/preview/preview-gateway.js';
import { PreviewTargets } from '../../src/preview/preview-targets.js';
import { resetTestData, startApi, testConfig } from './backend.js';
import { ScriptedRunner } from './scripted-runner.js';

/**
 * The real API and preview gateway over HTTPS, with the application at `app.example.test` and
 * previews at `*.preview.example.test`: one site, as on a server with a single domain. The browser
 * test (apps/web/e2e/https) maps both names to this port and attacks the application from a preview.
 *
 * Stand-ins: a TLS listener in place of the reverse proxy, an empty page in place of the web app,
 * and a page that sends hostile headers in place of a sandbox's preview.
 */
const PORT = Number(process.env['HTTPS_TEST_PORT'] ?? '5443');
const PREVIEW_DOMAIN = 'preview.example.test';

const config = testConfig({ WEB_ORIGIN: 'https://app.example.test', PREVIEW_BASE_DOMAIN: PREVIEW_DOMAIN, OPENSANDBOX_ENDPOINT_HOST: '127.0.0.1' });
await resetTestData(config);
const accounts = new Database(config);
await new Sessions(accounts, config).createAdmin('admin@example.test', 'a synthetic test password');
await accounts.close();
const api = await startApi(config, new ScriptedRunner());

// What a sandbox may answer when its code means harm: cookies for the whole site, an order to forget the site's cookies.
const sandbox = createServer((_request, response) => {
  response.writeHead(200, {
    'content-type': 'text/html',
    'set-cookie': ['__Host-incorta_session=planted-by-header; Path=/; Secure; Domain=example.test', 'incorta_session=planted-by-header; Path=/; Secure; Domain=example.test'],
    'clear-site-data': '"cookies"',
    'origin-agent-cluster': '?0',
  });
  response.end('<!doctype html><title>preview</title><h1>A page an agent wrote</h1>');
});
await new Promise<void>((resolve) => sandbox.listen(0, '127.0.0.1', resolve));
api.app.get(PreviewTargets).endpoint = () => Promise.resolve(`127.0.0.1:${String((sandbox.address() as AddressInfo).port)}`);

// One throwaway certificate, made by the tool the TLS tests use, in memory from here on.
const work = mkdtempSync(join(tmpdir(), 'incorta-https-'));
const compose = readFileSync(fileURLToPath(new URL('../../../../docker-compose.yml', import.meta.url)), 'utf8');
const image = /OPENSANDBOX_EGRESS_IMAGE:-([^}]+)\}/.exec(compose)?.[1] ?? '';
execFileSync('docker', ['run', '--rm', '--network', 'none', '--entrypoint', 'python3', '--volume', `${fileURLToPath(new URL('../tls/', import.meta.url))}:/src:ro`, '--volume', `${work}:/out`, image, '/src/make-certs.py', '/out', `*.${PREVIEW_DOMAIN}`]);
const tls = { key: readFileSync(join(work, 'trusted-key.pem')), cert: readFileSync(join(work, 'trusted-cert.pem')) };
rmSync(work, { recursive: true, force: true });

const apiPort = Number(new URL(api.url).port);
/** What reached the application's API and what it answered. A browser hides both from the page that asked, and at times from the test. */
let answers: Array<{ call: string; site: string | undefined; session: boolean; status: number }> = [];
const front = createTlsServer(tls, (request, response) => {
  const host = (request.headers.host ?? '').split(':')[0];
  const preview = host?.endsWith(`.${PREVIEW_DOMAIN}`) === true;
  if (!preview && request.url === '/answers') {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answers));
    answers = [];
    return;
  }
  if (!preview && !(request.url ?? '').startsWith('/api/')) {
    response.writeHead(200, { 'content-type': 'text/html', 'x-frame-options': 'DENY', 'origin-agent-cluster': '?1' }).end('<!doctype html><title>application</title>');
    return;
  }
  const port = preview ? api.app.get(PreviewGateway).port : apiPort;
  const onward = httpRequest({ host: '127.0.0.1', port, method: request.method, path: request.url, headers: request.headers }, (answer) => {
    if (!preview) {
      const site = request.headers['sec-fetch-site'];
      answers.push({ call: `${request.method ?? ''} ${request.url ?? ''}`, site: typeof site === 'string' ? site : undefined, session: (request.headers.cookie ?? '').includes('__Host-incorta_session='), status: answer.statusCode ?? 0 });
    }
    response.writeHead(answer.statusCode ?? 502, answer.headers);
    answer.pipe(response);
  });
  onward.on('error', () => response.destroy());
  // A chat gets its sandbox from a turn. Here it has one by the time its preview is asked for.
  const ready = request.url?.endsWith('/preview-session') === true ? api.database.query("update chats set sandbox_id = 'stand-in-' || id where sandbox_id is null") : Promise.resolve();
  void ready.then(
    () => request.pipe(onward),
    () => response.destroy(),
  );
});
front.listen(PORT, '127.0.0.1', () => {
  console.log(`HTTPS test server on 127.0.0.1:${String(PORT)}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    front.close();
    sandbox.close();
    void api.close().then(() => process.exit(0));
  });
}
