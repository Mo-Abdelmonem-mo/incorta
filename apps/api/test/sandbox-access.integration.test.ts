import { execFile } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { promisify } from 'node:util';
import { ConnectionConfig, Sandbox } from '@alibaba-group/opensandbox';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadAppConfig } from '../src/config/app-config.js';
import type { OpenSandboxSession } from '../src/sandbox/opensandbox-session.js';
import { ACCESS_HEADER, ACCESS_NONCE_KEY, BRIDGE_PORT, OpenSandboxService, PREVIEW_PORT } from '../src/sandbox/opensandbox.service.js';
import { POOL_METADATA_KEY } from '../src/sandbox/sandbox-pool.js';
import { credentialRules, infrastructureLogs, sandboxes, sh, TEST_DESTINATION } from './support/sandbox.js';

/**
 * Who may run commands in a sandbox. Its command service (execd) is published on a loopback
 * port of this machine, and the sandbox server forwards to it without asking for its own key,
 * so both must refuse a caller that does not hold the sandbox's access token.
 */
const config = loadAppConfig();
const ACCESS = { allowedHosts: [TEST_DESTINATION] };
const EXECD_PORT = 44772;
const run = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ command: 'id -u' }) };

/** The token, worked out here the way the service does, so that the test can look for it where it must not be. */
const tokenFor = (nonce: string): string =>
  createHmac('sha256', createHmac('sha256', config.openSandbox.apiKey).update('incorta/sandbox-access/v1').digest()).update(nonce).digest('base64url');

async function describeSandbox(sandboxId: string): Promise<{ direct: string; viaServer: string; nonce: string | undefined }> {
  const handle = await sandboxes.connect(sandboxId);
  try {
    const [endpoint, info] = await Promise.all([handle.getEndpoint(EXECD_PORT), handle.getInfo()]);
    return {
      direct: `http://${endpoint.endpoint}`,
      viaServer: `http://${config.openSandbox.domain}/v1/sandboxes/${sandboxId}/proxy/${String(EXECD_PORT)}`,
      nonce: info.metadata?.[ACCESS_NONCE_KEY],
    };
  } finally {
    await handle.close();
  }
}

const status = async (url: string, init: RequestInit = {}): Promise<number> => {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
  await response.body?.cancel();
  return response.status;
};

describe('access to a sandbox command service', () => {
  let session: OpenSandboxSession;
  let direct = '';
  let viaServer = '';
  let token = '';
  const extra: string[] = [];

  beforeAll(async () => {
    session = await sandboxes.create(ACCESS);
    const found = await describeSandbox(session.id);
    expect(found.nonce).toMatch(/^[0-9a-f]{32}$/);
    ({ direct, viaServer } = found);
    token = tokenFor(found.nonce ?? '');
  });

  afterAll(async () => {
    await session.destroy();
    await Promise.all(extra.map((id) => sandboxes.destroy(id).catch(() => undefined)));
  });

  it('refuses a caller without the token on the published port', async () => {
    expect(await status(`${direct}/command`, run)).toBe(401);
    expect(await status(`${direct}/files/info?path=/etc/hostname`)).toBe(401);
    expect(await status(`${direct}/proxy/${String(BRIDGE_PORT)}/`)).toBe(401);
    expect(await status(`${direct}/ping`)).toBe(401);
    expect(await status(`${direct}/command`, { ...run, headers: { ...run.headers, [ACCESS_HEADER]: 'a-guess' } })).toBe(401);
    // What the sandbox itself was given is a hash of the token, and is not accepted as the token.
    const verifier = `sha256:v1:${(await describeSandbox(session.id)).nonce ?? ''}:${createHash('sha256').update(token).digest('hex')}`;
    expect(await status(`${direct}/command`, { ...run, headers: { ...run.headers, [ACCESS_HEADER]: verifier } })).toBe(401);
  });

  it('refuses the same caller on the sandbox server route that needs no server key', async () => {
    expect(await status(`${viaServer}/command`, run)).toBe(401);
    expect(await status(`${viaServer}/files/info?path=/etc/hostname`)).toBe(401);
    expect(await status(`${viaServer}/proxy/${String(BRIDGE_PORT)}/`)).toBe(401);
    // The server's own key is not the sandbox's token.
    expect(await status(`${viaServer}/command`, { ...run, headers: { ...run.headers, 'OPEN-SANDBOX-API-KEY': config.openSandbox.apiKey } })).toBe(401);
  });

  it('lets the token through, which proves the refusals are about the token', async () => {
    expect(await status(`${direct}/command`, { ...run, headers: { ...run.headers, [ACCESS_HEADER]: token } })).toBe(200);
  });

  it('keeps everything the product does working', async () => {
    expect(await sh(session, 'id -u')).toBe('1000');
    await session.writeTextFile({ path: 'note.txt', content: 'kept' });
    expect(await session.readTextFile({ path: 'note.txt' })).toBe('kept');
    expect(await session.stat({ path: 'note.txt' })).toEqual({ type: 'file', size: 4 });
    expect(await credentialRules(session.id)).toEqual({ credentials: [], bindings: [] });
    expect((await sandboxes.usage(session.id))?.memoryTotalMiB).toBeGreaterThan(0);
    expect((await sandboxes.inspect(session.id))?.state).toBe('Running');
  });

  it('sends the token to the agent bridge port and never to the preview port', async () => {
    const bridge = await session.getPortEndpoint({ port: BRIDGE_PORT, protocol: 'ws' });
    expect(bridge.headers?.[ACCESS_HEADER]).toBe(token);
    const preview = await session.getPortEndpoint({ port: PREVIEW_PORT });
    expect(Object.keys(preview.headers ?? {})).toEqual([]);
  });

  it('is found again by an API that has restarted, running or paused', async () => {
    const restarted = new OpenSandboxService(config);
    const attached = await restarted.attach(session.id);
    expect(await attached.readTextFile({ path: 'note.txt' })).toBe('kept');
    await attached.stop();
    await attached.close();
    expect(await status(`${viaServer}/command`, run)).not.toBe(200);

    const resumed = await new OpenSandboxService(config).resume(session.id, ACCESS);
    try {
      expect(await sh(resumed, 'cat note.txt')).toBe('kept');
      // Waking it did not open it.
      const after = await describeSandbox(session.id);
      expect(await status(`${after.direct}/command`, run)).toBe(401);
      expect(await status(`${after.viaServer}/command`, run)).toBe(401);
      ({ direct, viaServer } = after);
    } finally {
      await resumed.close();
    }
  });

  it('protects a sandbox that waited in the pool, and hands it out usable', async () => {
    // What the pool does with the service: create it labelled, let go of it, take it by id later.
    const label = { [POOL_METADATA_KEY]: `access-test-${crypto.randomUUID().slice(0, 8)}` };
    const waiting = await sandboxes.create(ACCESS, undefined, label);
    extra.push(waiting.id);
    await waiting.close();
    expect((await sandboxes.listByMetadata(label)).map((sandbox) => sandbox.id)).toEqual([waiting.id]);
    const idle = await describeSandbox(waiting.id);
    expect(await status(`${idle.direct}/command`, run)).toBe(401);
    expect(await status(`${idle.viaServer}/command`, run)).toBe(401);

    const taken = await new OpenSandboxService(config).resume(waiting.id, ACCESS, 5);
    try {
      expect(await sh(taken, 'id -u')).toBe('1000');
      await taken.writeTextFile({ path: 'a.txt', content: 'x' });
      expect(await taken.readTextFile({ path: 'a.txt' })).toBe('x');
    } finally {
      await taken.close();
    }
    // Two sandboxes, two tokens: this one's does not open the other.
    expect(await status(`${direct}/command`, { ...run, headers: { ...run.headers, [ACCESS_HEADER]: tokenFor(idle.nonce ?? '') } })).toBe(401);
  });

  it('stores the token nowhere: not on the containers, in the sandbox, or in the logs', async () => {
    const inspect = async (name: string): Promise<string> => (await promisify(execFile)('docker', ['inspect', name], { maxBuffer: 64 * 1024 * 1024 })).stdout;
    const workload = await inspect(`sandbox-${session.id}`);
    const sidecar = await inspect(`sandbox-egress-${session.id}`);
    // The control: the hash the sandbox compares against is there, so the search can find things.
    expect(workload).toContain('EXECD_ACCESS_TOKEN=sha256:v1:');
    expect(workload.includes(token)).toBe(false);
    expect(sidecar.includes(token)).toBe(false);
    // Environment and arguments of every process the sandbox user can read. The hash is counted
    // too: a search that could see nothing would prove nothing.
    const handle = await sandboxes.connect(session.id);
    try {
      const count = async (pattern: string): Promise<number> => {
        const seen = await handle.commands.run(`cat /proc/[0-9]*/environ /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' '\\n' | grep -c -- '${pattern}' || true`);
        return Number(seen.logs.stdout.map((line) => line.text).join('').trim());
      };
      expect(await count('EXECD_ACCESS_[T]OKEN=sha256')).toBeGreaterThan(0);
      expect(await count(`[${token[0] ?? ''}]${token.slice(1)}`)).toBe(0);
    } finally {
      await handle.close();
    }
    expect((await infrastructureLogs(session.id)).includes(token)).toBe(false);
  });

  it('still serves a sandbox created before tokens existed', async () => {
    const old = await Sandbox.create({
      connectionConfig: new ConnectionConfig({ domain: config.openSandbox.domain, apiKey: config.openSandbox.apiKey, requestTimeoutSeconds: 300 }),
      image: config.sandbox.image,
      resource: config.sandbox.resource,
      timeoutSeconds: 300,
      readyTimeoutSeconds: 120,
      networkPolicy: { defaultAction: 'deny', egress: [] },
      env: { MITM_CA_STABILIZE_WINDOW: '0' },
      credentialProxy: { enabled: true },
    });
    extra.push(old.id);
    await old.close();
    const service = new OpenSandboxService(config);
    const attached = await service.attach(old.id);
    expect(await sh(attached, 'id -u')).toBe('1000');
    expect((await attached.getPortEndpoint({ port: BRIDGE_PORT })).headers).toBeUndefined();
    await attached.close();
    const resumed = await service.resume(old.id, { allowedHosts: [] });
    await resumed.writeTextFile({ path: 'b.txt', content: 'y' });
    expect(await resumed.readTextFile({ path: 'b.txt' })).toBe('y');
    await resumed.close();
  });
});
