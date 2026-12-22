import { execFile } from 'node:child_process';
import { createSocket, type Socket } from 'node:dgram';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { HarnessV1RequestTransformation } from '@ai-sdk/harness';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CredentialPolicy } from '../src/sandbox/credential-vault-mapping.js';
import type { OpenSandboxSession } from '../src/sandbox/opensandbox-session.js';
import { HarnessAgentRunner } from '../src/turns/harness-agent-runner.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, textOf } from './support/backend.js';
import { NO_POOL, sandboxes, sh } from './support/sandbox.js';
import { REPLY, ScriptedProvider } from './support/scripted-provider.js';

/**
 * Credential injection over HTTPS, against a local fixture instead of a provider.
 *
 * The egress sidecar verifies the certificate of whatever it forwards to, and that check is
 * never turned off. So this test starts the OpenSandbox server with a test build of the pinned
 * egress image that additionally trusts one throwaway authority, created here and valid for a
 * day. A certificate from a second authority, which the sidecar does not trust, is the control.
 *
 * It restarts the local OpenSandbox server twice, so it runs only through `pnpm test:tls`.
 */
const run = promisify(execFile);
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const TLS_DIR = fileURLToPath(new URL('./tls/', import.meta.url));
const TEST_IMAGE = 'incorta-egress-tls-test:local';
const HOST = 'host.docker.internal';

const CANARY = `canary-https-${crypto.randomUUID()}`;
const PLACEHOLDER = `aisdkhc_${crypto.randomUUID().replaceAll('-', '')}${'x'.repeat(11)}`;
const POLICY: CredentialPolicy = { host: HOST, methods: ['POST'], paths: ['/v1/messages'], header: 'x-api-key', scheme: 'https' };
const RULE: HarnessV1RequestTransformation = {
  match: { host: HOST, headers: [{ key: { exact: 'x-api-key' }, value: { exact: PLACEHOLDER } }] },
  transform: { headers: { 'x-api-key': CANARY } },
};

async function pinnedEgressImage(): Promise<string> {
  const compose = await readFile(join(ROOT, 'docker-compose.yml'), 'utf8');
  const image = /OPENSANDBOX_EGRESS_IMAGE:-([^}]+)\}/.exec(compose)?.[1];
  if (image === undefined) throw new Error('The pinned egress image was not found in docker-compose.yml.');
  return image;
}

async function restartOpenSandbox(egressImage?: string): Promise<void> {
  const env = { ...process.env };
  delete env['OPENSANDBOX_EGRESS_IMAGE'];
  if (egressImage !== undefined) env['OPENSANDBOX_EGRESS_IMAGE'] = egressImage;
  await run('docker', ['compose', 'up', '--detach', '--wait', '--force-recreate', 'opensandbox'], { cwd: ROOT, env });
}

describe('credential injection over HTTPS with a controlled TLS fixture', () => {
  const seen: Array<{ method: string; path: string; credential: string | undefined }> = [];
  /** The Host header of each request the server received. */
  const hosts: Array<string | undefined> = [];
  let work: string;
  let server: Server;
  let sandbox: OpenSandboxSession;
  const material = (name: string): Promise<Buffer> => readFile(join(work, name));

  /** Makes an HTTPS request from inside the sandbox. Prints the status, or the failure. */
  const request = (method: string, path: string, value: string): Promise<string> =>
    sh(
      sandbox,
      `node -e "fetch('https://${HOST}${path}',{method:'${method}',headers:{'x-api-key':'${value}'}})` +
        `.then(async r=>console.log('status', r.status, r.headers.get('x-echo'), await r.text()),e=>console.log('failed', e.cause?.code ?? e.message))"`,
    );

  /** The same, with any headers and connection options. Nothing here is interpreted by a shell. */
  const send = (options: { method?: string; path?: string; headers: Record<string, string>; servername?: string }): Promise<string> => {
    const encoded = Buffer.from(JSON.stringify({ host: HOST, servername: HOST, method: 'POST', path: '/v1/messages', ...options })).toString('base64');
    return sh(
      sandbox,
      `node -e "const r=require('https').request(JSON.parse(Buffer.from('${encoded}','base64')),s=>{s.resume();console.log('status',s.statusCode)});r.on('error',e=>console.log('failed',e.code??e.message));r.end()"`,
    );
  };

  /** A POST to the model path over HTTP/2, which the agent CLIs may negotiate with the sidecar. */
  const sendHttp2 = (headers: Record<string, string>): Promise<string> => {
    const encoded = Buffer.from(JSON.stringify({ ':method': 'POST', ':path': '/v1/messages', ...headers })).toString('base64');
    return sh(
      sandbox,
      `node -e "const c=require('http2').connect('https://${HOST}');let done=false;const say=(...a)=>{if(!done)console.log(...a);done=true;c.destroy()};c.on('error',e=>say('failed',e.code??e.message));const r=c.request(JSON.parse(Buffer.from('${encoded}','base64')));r.on('response',h=>say('status',h[':status'],c.alpnProtocol));r.on('error',e=>say('failed',e.code??e.message));r.on('close',()=>say('failed','closed'));r.end()"`,
    );
  };

  /** Runs requests that must not leave the sidecar, and checks that the server received none of them. */
  const expectUndelivered = async (...attempts: Array<() => Promise<string>>): Promise<void> => {
    const before = seen.length;
    for (const attempt of attempts) expect(await attempt()).toMatch(/^failed/);
    expect(seen).toHaveLength(before);
  };

  beforeAll(async () => {
    const egress = await pinnedEgressImage();
    work = await mkdtemp(join(tmpdir(), 'incorta-tls-'));
    await run('docker', [
      'run', '--rm', '--network', 'none', '--entrypoint', 'python3',
      '--volume', `${TLS_DIR}:/src:ro`, '--volume', `${work}:/out`,
      egress, '/src/make-certs.py', '/out', HOST,
    ]);
    await run('docker', [
      'build', '--quiet', '--file', join(TLS_DIR, 'egress.Dockerfile'),
      '--build-arg', `EGRESS_IMAGE=${egress}`, '--tag', TEST_IMAGE, work,
    ]);
    await restartOpenSandbox(TEST_IMAGE);

    server = createServer({ key: await material('trusted-key.pem'), cert: await material('trusted-cert.pem') }, (incoming, response) => {
      const credential = incoming.headers['x-api-key'];
      hosts.push(incoming.headers.host);
      seen.push({
        method: incoming.method ?? '',
        path: (incoming.url ?? '').split('?')[0] ?? '',
        credential: typeof credential === 'string' ? credential : undefined,
      });
      // Echoed back on purpose, in a header and, when asked, in the body.
      const body = (incoming.url ?? '').endsWith('?echo-in-body') ? `echo ${String(credential)}` : 'ok';
      response.writeHead(200, { 'content-type': 'text/plain', 'x-echo': String(credential) }).end(body);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(443, '0.0.0.0', resolve);
    });

    sandbox = await sandboxes.create({ allowedHosts: [HOST], credentialPolicy: POLICY });
    await sandbox.addRequestTransformations([RULE]);
  });

  afterAll(async () => {
    await sandbox.destroy().catch(() => undefined);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    // Back to the egress image without the test authority.
    await restartOpenSandbox();
    await run('docker', ['image', 'rm', TEST_IMAGE]).catch(() => undefined);
    await rm(work, { recursive: true, force: true });
  });

  it('injects the credential into the allowed HTTPS request only, and hides it from the sandbox', async () => {
    const output = await request('POST', '/v1/messages', PLACEHOLDER);
    expect(output).toMatch(/^status 200/);
    expect(seen.at(-1)).toEqual({ method: 'POST', path: '/v1/messages', credential: CANARY });
    expect(output).not.toContain(CANARY);

    // Another method, another path or another value: nothing is injected, and nothing is sent.
    await expectUndelivered(
      () => request('GET', '/v1/messages', PLACEHOLDER),
      () => request('POST', '/v1/models', PLACEHOLDER),
      () => request('POST', '/v1/messages', 'guessed-value'),
    );
    expect(seen).toHaveLength(1);
  });

  it('sends the provider host nothing under a key the sandbox brought itself', async () => {
    const own = `sk-ant-own-${crypto.randomUUID()}`;
    await expectUndelivered(
      // The request the credential is for, and others, with a key of the sandbox's own.
      () => request('POST', '/v1/messages', own),
      () => request('POST', '/v1/files', own),
      () => request('GET', '/v1/files', own),
      () => request('PUT', '/v1/messages', own),
      () => send({ headers: { authorization: `Bearer ${own}` } }),
      () => send({ headers: {} }),
      // The placeholder in a header the provider ignores, so that the request counts as injected.
      () => send({ headers: { 'x-api-key': own, 'x-other': PLACEHOLDER } }),
      () => send({ headers: { 'x-api-key': PLACEHOLDER, authorization: `Bearer ${own}` } }),
      // The provider's name written differently.
      () => send({ headers: { 'x-api-key': own, host: `${HOST.toUpperCase()}.` } }),
      () => send({ headers: { 'x-api-key': own, host: `${HOST}:443` } }),
    );
    // The same over HTTP/2, where the name is the :authority and a Host header can be sent beside it.
    // The fixture speaks HTTP/1.1 only, so an HTTP/2 request the sidecar lets through ends at its
    // connection to the fixture (502). One it drops never gets that far: the stream is reset.
    expect(await sendHttp2({ 'x-api-key': PLACEHOLDER })).toBe('status 502 h2');
    await expectUndelivered(
      () => sendHttp2({ 'x-api-key': own }),
      () => sendHttp2({ 'x-api-key': own, ':path': '/v1/files' }),
      () => sendHttp2({ 'x-api-key': own, ':authority': 'other.example' }),
      () => sendHttp2({ 'x-api-key': PLACEHOLDER, ':authority': 'other.example' }),
    );
    // The stored credential still works afterwards.
    expect(await request('POST', '/v1/messages', PLACEHOLDER)).toMatch(/^status 200/);
    expect(seen.at(-1)?.credential).toBe(CANARY);
  });

  it('answers the questions Claude Code asks at its start itself, over HTTPS as well', async () => {
    const before = seen.length;
    expect(await request('GET', '/api/claude_code/settings', PLACEHOLDER)).toMatch(/^status 404/);
    expect(await request('GET', '/api/claude_code/policy_limits', PLACEHOLDER)).toMatch(/^status 404/);
    expect(await request('GET', '/api/claude_code/other', PLACEHOLDER)).toMatch(/^failed/);
    expect(seen).toHaveLength(before);
  });

  it('closes a TLS connection to the provider address that names no server', async () => {
    // Without a server name the sidecar does not decrypt, so it could not see the request inside.
    const before = seen.length;
    const output = await sh(
      sandbox,
      `node -e "require('dns').lookup('${HOST}',{family:4},(x,ip)=>{const s=require('tls').connect({host:ip,port:443,rejectUnauthorized:false},()=>s.write('POST /v1/messages HTTP/1.1\\r\\nhost: ${HOST}\\r\\nx-api-key: own-key\\r\\ncontent-length: 0\\r\\nconnection: close\\r\\n\\r\\n'));let d='';s.on('data',c=>d+=c);s.on('error',e=>console.log('failed',e.code??e.message));s.on('close',()=>console.log('closed',d.split('\\r\\n')[0]))})"`,
    );
    expect(output).not.toContain('200');
    expect(output).toMatch(/failed|closed/);
    expect(seen).toHaveLength(before);
  });

  it('lets no UDP reach the provider host, so HTTP/3 cannot go around the proxy', async () => {
    // Only TCP 80 and 443 pass through the sidecar's proxy; egress/incorta_ports.py closes the rest.
    const received: number[] = [];
    const sockets = await Promise.all(
      [443, 0].map(
        (port) =>
          new Promise<Socket>((resolve, reject) => {
            const socket = createSocket('udp4');
            socket.once('error', reject);
            socket.on('message', () => received.push(socket.address().port));
            socket.bind(port, '0.0.0.0', () => { resolve(socket); });
          }),
      ),
    );
    try {
      const ports = sockets.map((socket) => socket.address().port);
      const output = await sh(
        sandbox,
        `node -e "const s=require('dgram').createSocket('udp4');let n=0;for(const p of [${ports.join(',')}])s.send('quic',p,'${HOST}',e=>{console.log(p===443?'h3':'other',e?'failed':'sent');if(++n===2)s.close()})"`,
      );
      console.log('UDP from the sandbox:', output.replaceAll('\n', ', '));
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(received).toEqual([]);
    } finally {
      for (const socket of sockets) socket.close();
    }
  });

  it('hides a credential echoed in a response header or in a response body', async () => {
    expect(await request('POST', '/v1/messages', PLACEHOLDER)).toBe('status 200 [REDACTED] ok');
    expect(seen.at(-1)?.credential).toBe(CANARY);
    // The header is redacted by the sidecar itself, the body by egress/incorta_guard.py.
    const echoed = await request('POST', '/v1/messages?echo-in-body', PLACEHOLDER);
    expect(echoed).toContain(`echo ${'*'.repeat(CANARY.length)}`);
    expect(echoed).not.toContain(CANARY);
  });

  it('sends nothing when the Host header and the TLS connection name different sites', async () => {
    await expectUndelivered(
      // The TLS connection is made to the provider, but the request asks for another site.
      () => send({ headers: { host: 'other.example', 'x-api-key': PLACEHOLDER } }),
      () => send({ headers: { host: 'other.example', 'x-api-key': 'own-key' } }),
      // The reverse: another site's name on the connection, the provider's in the request.
      () => send({ servername: 'other.example', headers: { 'x-api-key': PLACEHOLDER } }),
    );
    expect(hosts).not.toContain('other.example');
  });

  it('sends the provider host nothing at all once the credential is revoked', async () => {
    await sandbox.revokeCredentials();
    await expectUndelivered(
      () => request('POST', '/v1/messages', PLACEHOLDER),
      () => request('POST', '/v1/messages', 'own-key'),
      () => request('GET', '/v1/files', 'own-key'),
      () => send({ headers: { host: 'other.example', 'x-api-key': 'own-key' } }),
    );
    await sandbox.addRequestTransformations([RULE]);
    expect(await request('POST', '/v1/messages', PLACEHOLDER)).toMatch(/^status 200/);
    expect(seen.at(-1)?.credential).toBe(CANARY);
  });

  it('stops using a stored credential over HTTPS once its time is up, without anyone removing it', async () => {
    const leased = await sandboxes.create({ allowedHosts: [HOST], credentialPolicy: POLICY, credentialLifetimeSeconds: 6 });
    try {
      const post = `node -e "fetch('https://${HOST}/v1/messages',{method:'POST',headers:{'x-api-key':'${PLACEHOLDER}'}}).then(r=>console.log('status',r.status),e=>console.log('failed',e.cause?.code??e.message))"`;
      await leased.addRequestTransformations([RULE]);
      expect(await sh(leased, post)).toContain('status 200');
      expect(seen.at(-1)?.credential).toBe(CANARY);
      await new Promise((resolve) => setTimeout(resolve, 8000));
      const before = seen.length;
      expect(await sh(leased, post)).toContain('failed');
      expect(seen).toHaveLength(before);
    } finally {
      await leased.destroy();
    }
  }, 120_000);

  it('sends nothing to a server whose certificate the sidecar does not trust', async () => {
    server.setSecureContext({ key: await material('untrusted-key.pem'), cert: await material('untrusted-cert.pem') });
    const before = seen.length;
    const output = await request('POST', '/v1/messages', PLACEHOLDER);
    expect(output).not.toMatch(/^status 200/);
    expect(output).not.toContain(CANARY);
    expect(seen).toHaveLength(before);

    // The same request succeeds again with the trusted certificate: the refusal was the certificate.
    server.setSecureContext({ key: await material('trusted-key.pem'), cert: await material('trusted-cert.pem') });
    expect(await request('POST', '/v1/messages', PLACEHOLDER)).toMatch(/^status 200/);
    expect(seen.at(-1)?.credential).toBe(CANARY);
  });

  /**
   * The closest an offline test gets to a live turn: the real agent CLIs, over HTTPS on port
   * 443, through the intercepting sidecar, exactly as they will reach a provider. It shows that
   * each CLI trusts the sidecar, which requests it makes, and that the credential is attached
   * to the model request and to nothing else.
   */
  describe('the real agent CLIs over HTTPS', () => {
    const keys = { anthropic: `canary-https-anthropic-${crypto.randomUUID()}`, openai: `canary-https-openai-${crypto.randomUUID()}` };
    const provider = new ScriptedProvider();
    let api: TestApi;
    let user: TestUser;
    const chatIds: string[] = [];

    beforeAll(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await provider.start({ key: await material('trusted-key.pem'), cert: await material('trusted-cert.pem') });
      const config = testConfig({ ANTHROPIC_API_KEY: keys.anthropic, OPENAI_API_KEY: keys.openai, OPENAI_SPEND_LIMIT_USD: '5' });
      await resetTestData(config);
      const origin = `https://${HOST}`;
      api = await startApi(config, new HarnessAgentRunner(sandboxes, config, { mode: 'stand-in', origins: { anthropic: origin, openai: origin } }, NO_POOL));
      user = await TestUser.signIn(api.url);
    });

    afterAll(async () => {
      for (const chatId of chatIds) await user.request('DELETE', `/chats/${chatId}`);
      await api.close();
      await provider.stop();
      // The outer cleanup closes this server again; give it something to close.
      await new Promise<void>((resolve) => server.listen(443, '0.0.0.0', resolve));
    });

    it.each([
      ['claude-code', 'claude-haiku-5-5', 'anthropic', '/v1/messages'],
      ['opencode', 'gpt-5.4-mini', 'openai', '/v1/responses'],
      ['opencode', 'claude-haiku-5-5', 'anthropic', '/v1/messages'],
    ] as const)('%s with %s completes a turn and sends the credential only on the model request', async (agentId, modelId, providerId, modelPath) => {
      const from = provider.requests.length;
      const chat = await user.createChat(agentId, modelId);
      chatIds.push(chat.id);
      const chunks = await readStream(await user.send(chat.id, 'Say hello.'));
      expect(textOf(chunks)).toBe(REPLY);

      const made = provider.requests.slice(from);
      // Evidence for the broker rules: every distinct request the CLI made to the provider's address.
      console.log(`${agentId} + ${modelId}:`, [...new Set(made.map((r) => `${r.upgrade ? 'UPGRADE ' : ''}${r.method} ${r.path}${r.query === '' ? '' : `?${r.query}`}`))].join(' | '));
      // The sidecar lets the provider host receive the model request and nothing else.
      expect(made.filter((r) => !(r.method === 'POST' && r.path === modelPath))).toEqual([]);
      const credential = providerId === 'anthropic' ? keys.anthropic : `Bearer ${keys.openai}`;
      const model = made.filter((r) => r.method === 'POST' && r.path === modelPath);
      expect(model.length).toBeGreaterThan(0);
      expect(model.every((r) => r.credential === credential)).toBe(true);
      // Nothing else carried it, and nothing tried a transport the broker does not cover.
      expect(made.filter((r) => !(r.method === 'POST' && r.path === modelPath)).some((r) => r.credential?.includes('canary') === true)).toBe(false);
      expect(made.some((r) => r.upgrade)).toBe(false);
    });
  });
});
