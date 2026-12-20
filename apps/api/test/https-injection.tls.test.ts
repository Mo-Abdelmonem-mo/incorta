import { execFile } from 'node:child_process';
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
import { sandboxes, sh } from './support/sandbox.js';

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

    expect(await request('GET', '/v1/messages', PLACEHOLDER)).toMatch(/^status 200/);
    expect(seen.at(-1)).toEqual({ method: 'GET', path: '/v1/messages', credential: PLACEHOLDER });
    expect(await request('POST', '/v1/models', PLACEHOLDER)).toMatch(/^status 200/);
    expect(seen.at(-1)).toEqual({ method: 'POST', path: '/v1/models', credential: PLACEHOLDER });
    expect(await request('POST', '/v1/messages', 'guessed-value')).toMatch(/^status 200/);
    expect(seen.at(-1)).toEqual({ method: 'POST', path: '/v1/messages', credential: 'guessed-value' });
    expect(seen).toHaveLength(4);
  });

  it('hides a credential echoed in a response header, but not one echoed in a response body', async () => {
    expect(await request('POST', '/v1/messages', PLACEHOLDER)).toBe('status 200 [REDACTED] ok');
    expect(seen.at(-1)?.credential).toBe(CANARY);
    // A known limit of the sidecar, recorded here so that a change in it is noticed. It is why
    // the broker only acts on the one provider path that is known not to return the key.
    expect(await request('POST', '/v1/messages?echo-in-body', PLACEHOLDER)).toContain(`echo ${CANARY}`);
  });

  it('does not inject into a request that names another site in its Host header', async () => {
    // The TLS connection is made to the allowed host, but the request asks for another site.
    const output = await sh(
      sandbox,
      `node -e "const r=require('https').request({host:'${HOST}',servername:'${HOST}',path:'/v1/messages',method:'POST',headers:{host:'other.example','x-api-key':'${PLACEHOLDER}'}},s=>{s.resume();console.log('status',s.statusCode)});r.on('error',e=>console.log('failed',e.code??e.message));r.end()"`,
    );
    // Passed on, but with the placeholder: a server sharing an address with the provider is not sent the key.
    expect(output).toBe('status 200');
    expect([hosts.at(-1), seen.at(-1)?.credential]).toEqual(['other.example', PLACEHOLDER]);
  });

  it('stops injecting once the credential is revoked', async () => {
    await sandbox.revokeCredentials();
    expect(await request('POST', '/v1/messages', PLACEHOLDER)).toMatch(/^status 200/);
    expect(seen.at(-1)?.credential).toBe(PLACEHOLDER);
    await sandbox.addRequestTransformations([RULE]);
  });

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
});
