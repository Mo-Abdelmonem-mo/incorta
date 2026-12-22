/**
 * The proxy as it is deployed: the pinned Caddy image with deploy/Caddyfile, with stand-ins for the
 * API and the preview gateway behind it. Shows what gets through and what does not.
 *
 *   node --test deploy/test/proxy.test.mjs      (needs Docker; free port 18445)
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const PORT = 18445;
const APP = 'app.example.test';
const PREVIEW = 'some-preview.app-preview.example.test';
const PASSWORD = randomBytes(24).toString('base64url');
const gate = (user, password) => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
const WEBSOCKET_KEY = randomBytes(16).toString('base64');
const GOOD = gate('visitor', PASSWORD);
const root = fileURLToPath(new URL('../..', import.meta.url));
const image = /^FROM (caddy:\S+) AS web$/m.exec(readFileSync(`${root}/deploy/Dockerfile`, 'utf8'))[1];
const name = `incorta-proxy-test-${randomBytes(4).toString('hex')}`;
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', env: { ...process.env, MSYS_NO_PATHCONV: '1' } }).trim();

/** Tells what reached it. `/slow` sends two events with a pause between them; an upgrade is accepted and echoed. */
const STAND_IN = `
const { createServer } = require('node:http');
for (const port of [3001, 3002]) createServer((req, res) => {
  if (req.url.endsWith('/slow')) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: first\\n\\n');
    return void setTimeout(() => res.end('data: last\\n\\n'), 1500);
  }
  res.end(JSON.stringify({ port, url: req.url, headers: req.headers }));
}).on('upgrade', (req, socket) => {
  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nupgrade: websocket\\r\\nconnection: Upgrade\\r\\n\\r\\n' + JSON.stringify({ port, headers: req.headers }));
  socket.on('data', (data) => socket.write(data));
}).listen(port, '127.0.0.1');`;

function call(host, path, { headers = {}, method = 'GET', onData } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: PORT, servername: host, path, method, headers: { host, ...headers }, rejectUnauthorized: false, maxHeaderSize: 2 ** 20 }, (res) => {
      let body = '';
      res.on('data', (chunk) => {
        body += chunk;
        onData?.(String(chunk));
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body, seen: body.startsWith('{') ? JSON.parse(body) : undefined }));
    });
    req.on('upgrade', (res, socket, head) => resolve({ status: res.statusCode, socket, head: String(head) }));
    req.on('error', reject);
    req.end();
  });
}

before(async () => {
  const hash = docker('run', '--rm', image, 'caddy', 'hash-password', '--plaintext', PASSWORD);
  docker('run', '-d', '--rm', '--name', `${name}-net`, '-p', `127.0.0.1:${PORT}:8443`, '--entrypoint', 'sleep', image, '600');
  docker('run', '-d', '--rm', '--init', '--name', `${name}-behind`, '--network', `container:${name}-net`, 'node:24-trixie-slim', 'node', '-e', STAND_IN);
  docker(
    'run', '-d', '--rm', '--name', name, '--network', `container:${name}-net`,
    ...Object.entries({ APP_HOST: APP, PREVIEW_BASE_DOMAIN: 'app-preview.example.test', APP_TLS: 'internal', PREVIEW_TLS: 'internal', GATE_USER: 'visitor', GATE_PASSWORD_HASH: hash }).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
    '-v', `${root}/deploy/Caddyfile:/etc/caddy/Caddyfile:ro`, image,
  );
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const up = await call(APP, '/api/health', { headers: { authorization: GOOD } }).then((answer) => answer.status === 200, () => false);
    if (up) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`The proxy did not start:\n${docker('logs', name)}`);
});

after(() => {
  for (const container of [name, `${name}-behind`, `${name}-net`]) {
    try {
      docker('rm', '-f', container);
    } catch {
      // Not started.
    }
  }
});

test('nothing of the application is given out without the password', async () => {
  const wrong = [undefined, gate('visitor', 'wrong'), gate('visitor', ''), gate('', PASSWORD), gate('VISITOR', PASSWORD), `Bearer ${PASSWORD}`, 'Basic', 'Basic !!!'];
  for (const path of ['/', '/index.html', '/assets/app.js', '/api/health', '/api/session', '/api/chats', '//api/chats', '/%61pi/health', '/api/../api/health', '/api/health?x=/public']) {
    for (const authorization of wrong) {
      for (const method of ['GET', 'POST', 'OPTIONS', 'HEAD']) {
        const answer = await call(APP, path, { method, headers: authorization === undefined ? {} : { authorization } });
        assert.equal(answer.status, 401, `${method} ${path} with ${authorization === undefined ? 'nothing' : 'a wrong password'}`);
        assert.equal(answer.seen, undefined);
      }
    }
  }
  // A claim to come from the proxy, another host's path, or an upgrade does not help either.
  for (const headers of [{ 'x-forwarded-user': 'visitor', 'x-forwarded-for': '127.0.0.1' }, { 'x-original-url': '/api/health' }, { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': WEBSOCKET_KEY }]) {
    assert.equal((await call(APP, '/api/health', { headers })).status, 401);
  }
});

test('the password ends at the proxy, and only the two cookies of the application go on', async () => {
  const planted = Array.from({ length: 150 }, (_, index) => `planted${index}=${'x'.repeat(4000)}`);
  const cookie = ['__Host-incorta_session=own', ...planted, 'incorta_session=bad', '__host-incorta_session=bad', '__Host-incorta_device=known.1'].join('; ');
  const { status, seen } = await call(APP, '/api/chats', { headers: { authorization: GOOD, cookie } });
  assert.equal(status, 200);
  assert.equal(seen.port, 3001);
  assert.equal(seen.headers.authorization, undefined);
  assert.equal(seen.headers.cookie, '__Host-incorta_session=own; __Host-incorta_device=known.1');
  assert.ok(!JSON.stringify(seen).includes(PASSWORD) && !JSON.stringify(seen).includes(GOOD.slice(6)));
});

test('a preview is passed to the gateway alone, without the password and without asking for it', async () => {
  const { status, headers, seen } = await call(PREVIEW, '/page', { headers: { authorization: GOOD } });
  assert.equal(status, 200);
  assert.equal(headers['www-authenticate'], undefined);
  assert.equal(seen.port, 3002);
  assert.equal(seen.headers.host, PREVIEW);
  assert.equal(seen.headers.authorization, undefined);
  // The name of the application's host decides, not the name asked for in the TLS handshake.
  assert.equal((await call(PREVIEW, '/api/health', { headers: { host: APP } })).status, 401);
});

test('events arrive one by one, on both names', async () => {
  for (const [host, headers] of [[APP, { authorization: GOOD }], [PREVIEW, {}]]) {
    const times = [];
    const { body } = await call(host, '/api/slow', { headers, onData: () => times.push(performance.now()) });
    assert.equal(body, 'data: first\n\ndata: last\n\n');
    assert.ok(times.at(-1) - times[0] > 1000, `${host}: the first event was held back`);
  }
});

test('a WebSocket reaches a preview, as hot reload needs', async () => {
  const headers = { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': WEBSOCKET_KEY, authorization: GOOD };
  const { status, socket, head } = await call(PREVIEW, '/', { headers });
  assert.equal(status, 101);
  let received = head;
  socket.on('data', (data) => (received += data));
  socket.write('ping-from-page');
  for (let attempt = 0; attempt < 50 && !received.includes('ping-from-page'); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  socket.destroy();
  assert.ok(received.includes('ping-from-page'));
  assert.ok(received.includes('"port":3002') && !received.includes('authorization'));
});
