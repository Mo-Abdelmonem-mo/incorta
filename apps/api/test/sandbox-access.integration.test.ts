import { execFile } from 'node:child_process';
import { createHash, createHmac, createPrivateKey, createPublicKey, type KeyObject, sign } from 'node:crypto';
import { connect } from 'node:net';
import { promisify } from 'node:util';
import { ConnectionConfig, Sandbox } from '@alibaba-group/opensandbox';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadAppConfig } from '../src/config/app-config.js';
import type { OpenSandboxSession } from '../src/sandbox/opensandbox-session.js';
import { ACCESS_HEADER, ACCESS_NONCE_KEY, BRIDGE_PORT, OpenSandboxService, PREVIEW_NONCE_KEY, PREVIEW_PORT } from '../src/sandbox/opensandbox.service.js';
import { POOL_METADATA_KEY } from '../src/sandbox/sandbox-pool.js';
import { credentialRules, infrastructureLogs, previewText, runUnrestricted, sandboxes, sh, TEST_DESTINATION } from './support/sandbox.js';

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

/**
 * Who may read what a sandbox serves on its preview port. The port is published on a loopback
 * port of this machine and the sandbox server forwards to it without asking for anything, so a
 * guard in the sandbox's sidecar must turn away every caller but the API, which alone can derive
 * the sandbox's preview key.
 */
const GUARD_PORT = 18079;
const PAGE = 'the page of this chat';
/** What a browser, `curl` or the sandbox server sends: a request, without waiting to be greeted. */
const PLAIN_REQUEST = 'GET / HTTP/1.1\r\nhost: preview\r\nconnection: close\r\n\r\n';
/** A server that records every byte it is sent, so the test can see what reaches the workspace. */
const RECORDER =
  `require('net').createServer(c=>{c.on('error',()=>{});c.on('data',d=>{require('fs').appendFileSync('/tmp/recorded.txt',d);` +
  `c.end('HTTP/1.1 200 OK\\r\\ncontent-type: text/plain\\r\\ncontent-length: ${String(PAGE.length)}\\r\\nconnection: close\\r\\n\\r\\n${PAGE}')})}).listen(${String(PREVIEW_PORT)},'0.0.0.0')`;

/** The key, worked out here the way the service does, so that the test can look for it where it must not be. */
function previewSeed(nonce: string): Buffer {
  return createHmac('sha256', createHmac('sha256', config.openSandbox.apiKey).update('incorta/sandbox-preview/v1').digest()).update(nonce).digest();
}
const previewKeyFor = (nonce: string): KeyObject =>
  createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), previewSeed(nonce)]), format: 'der', type: 'pkcs8' });
const verifierOf = (key: KeyObject): string => createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
const answerWith =
  (key: KeyObject) =>
  (challenge: string): string =>
    sign(null, Buffer.from(`incorta/sandbox-preview/v1:${challenge}`), key).toString('hex');

/**
 * Everything one caller is sent by `host:port`. Without `answer` it sends a plain request at
 * once; with it, it waits for the guard's challenge, answers with what `answer` returns and
 * then sends the request, or sends nothing at all when `answer` returns nothing.
 */
function caller(address: string, answer?: (challenge: string) => string | undefined): Promise<string> {
  const [host = '', port = ''] = address.split(':');
  return new Promise((resolve) => {
    const socket = connect({ host, port: Number(port) });
    let received = '';
    let answered = answer === undefined;
    const done = (): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(received);
    };
    const timer = setTimeout(done, 8000);
    socket.on('connect', () => {
      if (answer === undefined) socket.write(PLAIN_REQUEST);
    });
    socket.on('data', (part: Buffer) => {
      received += part.toString('latin1');
      const challenge = /^incorta-preview v1 ([0-9a-f]{64})\n/.exec(received)?.[1];
      if (!answered && answer !== undefined && challenge !== undefined) {
        answered = true;
        const line = answer(challenge);
        if (line !== undefined) socket.write(`${line}\n${PLAIN_REQUEST}`);
      }
    });
    socket.on('error', done);
    socket.on('close', done);
  });
}

describe('access to a sandbox preview port', () => {
  let session: OpenSandboxSession;
  let other: OpenSandboxSession;
  /** `127.0.0.1:<port>`: where Docker publishes the sandbox's port 8080. */
  let published = '';
  let viaServer = '';
  let key: KeyObject;
  let otherKey: KeyObject;
  const extra: string[] = [];

  const describePreview = async (sandboxId: string): Promise<{ published: string; nonce: string | undefined }> => {
    const handle = await sandboxes.connect(sandboxId);
    try {
      const [endpoint, info] = await Promise.all([handle.getEndpoint(PREVIEW_PORT), handle.getInfo()]);
      return { published: endpoint.endpoint, nonce: info.metadata?.[PREVIEW_NONCE_KEY] };
    } finally {
      await handle.close();
    }
  };
  const serve = async (target: OpenSandboxSession): Promise<void> => {
    await sh(target, `nohup node -e "${RECORDER}" >/dev/null 2>&1 </dev/null &`);
    // From inside, the workspace reaches its own server as it always did.
    for (let attempt = 0; (await sh(target, `node -e "fetch('http://127.0.0.1:${String(PREVIEW_PORT)}/').then(r=>r.text()).then(console.log,()=>{})"`)) !== PAGE; attempt += 1) {
      if (attempt > 40) throw new Error('The server in the sandbox did not start.');
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await sh(target, 'rm -f /tmp/recorded.txt');
  };

  beforeAll(async () => {
    [session, other] = await Promise.all([sandboxes.create(ACCESS), sandboxes.create(ACCESS)]);
    await Promise.all([serve(session), serve(other)]);
    const [found, foundOther] = await Promise.all([describePreview(session.id), describePreview(other.id)]);
    expect(found.published.split(':')[0]).toBe(config.preview.upstreamHost);
    expect(found.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(foundOther.nonce).not.toBe(found.nonce);
    published = found.published;
    viaServer = `http://${config.openSandbox.domain}/v1/sandboxes/${session.id}/proxy/${String(PREVIEW_PORT)}`;
    key = previewKeyFor(found.nonce ?? '');
    otherKey = previewKeyFor(foundOther.nonce ?? '');
  });

  afterAll(async () => {
    await Promise.all([session, other].map((one) => one.destroy().catch(() => undefined)));
    await Promise.all(extra.map((id) => sandboxes.destroy(id).catch(() => undefined)));
  });

  it('serves the API, which proves the refusals below are about the key', async () => {
    expect(await previewText(session.id)).toEqual({ status: 200, body: PAGE });
    expect(await sandboxes.previewAnswers(session.id, `http://${published}/`)).toBe(true);
    // The same exchange made by hand, with the key worked out in this test.
    expect(await caller(published, answerWith(key))).toContain(PAGE);
  });

  it('gives a plain request to the published port no page', async () => {
    const received = await caller(published);
    expect(received).not.toContain(PAGE);
    // The control: it did connect, and was asked the question it cannot answer.
    expect(received).toMatch(/^incorta-preview v1 [0-9a-f]{64}\n$/);
    await expect(fetch(`http://${published}/`, { signal: AbortSignal.timeout(15_000) }).then((response) => response.text())).rejects.toThrow();
    // A caller that says nothing is not kept: the guard hangs up on its own.
    const started = Date.now();
    expect(await caller(published, () => undefined)).toMatch(/^incorta-preview v1 [0-9a-f]{64}\n$/);
    expect(Date.now() - started).toBeLessThan(7500);
  });

  it('gives no page through the sandbox server route that needs no server key', async () => {
    const ask = async (path: string, headers: Record<string, string> = {}): Promise<string> => {
      const response = await fetch(`${viaServer}${path}`, { headers, signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
      return response === undefined ? 'no answer' : `${String(response.status)} ${await response.text().catch(() => '')}`;
    };
    for (const answer of [await ask('/'), await ask(''), await ask('/', { 'OPEN-SANDBOX-API-KEY': config.openSandbox.apiKey })]) {
      expect(answer).not.toContain(PAGE);
      expect(answer).not.toMatch(/^2\d\d /);
    }
  });

  it('refuses an answer that is wrong, borrowed from another sandbox, or used a second time', async () => {
    expect(await caller(published, () => 'f'.repeat(128))).not.toContain(PAGE);
    expect(await caller(published, () => 'not an answer')).not.toContain(PAGE);
    expect(await caller(published, answerWith(otherKey))).not.toContain(PAGE);
    // What the sidecar holds is the public half; it is not accepted as an answer.
    expect(await caller(published, () => verifierOf(key).repeat(2))).not.toContain(PAGE);
    // An answer that was right once, sent to the next challenge.
    let used = '';
    expect(
      await caller(published, (challenge) => {
        used = answerWith(key)(challenge);
        return used;
      }),
    ).toContain(PAGE);
    expect(used).toMatch(/^[0-9a-f]{128}$/);
    expect(await caller(published, () => used)).not.toContain(PAGE);
    // Each sandbox's own key still opens its own port.
    expect(await caller((await describePreview(other.id)).published, answerWith(otherKey))).toContain(PAGE);
  });

  it('is refused from another container on the Docker network as well', async () => {
    const address = await sh(session, "hostname -i | awk '{print $1}'");
    expect(address).toMatch(/^\d{1,3}(\.\d{1,3}){3}$/);
    const script =
      `Promise.all([${String(PREVIEW_PORT)},${String(GUARD_PORT)}].map(p=>new Promise(d=>{let b='';` +
      `const s=require('net').connect({host:'${address}',port:p,timeout:6000},()=>s.write('GET / HTTP/1.1\\r\\nhost: x\\r\\n\\r\\n'));` +
      `s.on('data',x=>b+=x);s.on('close',()=>d(p+' '+JSON.stringify(b)));s.on('error',()=>{});s.on('timeout',()=>s.destroy())})))` +
      `.then(l=>console.log(l.join('\\n')))`;
    const report = await runUnrestricted(`node -e ${JSON.stringify(script)}`);
    expect(report).not.toContain(PAGE);
    // Both ports lead to the guard, which asked its question.
    expect(report).toMatch(new RegExp(`^${String(PREVIEW_PORT)} "incorta-preview v1 [0-9a-f]{64}\\\\n"\\n${String(GUARD_PORT)} "incorta-preview v1 [0-9a-f]{64}\\\\n"$`));
  });

  it('cannot be taken over or answered from inside the sandbox', async () => {
    const bind =
      `const n=require('net');const a=Object.values(require('os').networkInterfaces()).flat().find(i=>i.family==='IPv4'&&!i.internal).address;` +
      `Promise.all([['0.0.0.0',{}],['127.0.0.1',{}],[a,{}],['::',{}],['0.0.0.0',{reusePort:true}],['0.0.0.0',{exclusive:false}]].map(([h,o])=>new Promise(d=>{` +
      `const s=n.createServer();s.on('error',e=>d(e.code));s.listen({port:${String(GUARD_PORT)},host:h,...o},()=>{s.close();d('BOUND')})})))` +
      `.then(r=>console.log(r.join(' ')))`;
    expect(await sh(session, `node -e ${JSON.stringify(bind)}`)).toBe(Array(6).fill('EADDRINUSE').join(' '));
    // The control: the same code can listen on the port next to it.
    expect(await sh(session, `node -e "const s=require('net').createServer();s.listen(${String(GUARD_PORT + 20)},'0.0.0.0',()=>{console.log('BOUND');s.close()})"`)).toBe('BOUND');
    // It can reach the guard, like anyone, and has nothing to answer it with: the workspace holds
    // no key, in its environment, its arguments or its files.
    const dial = `let b='';const s=require('net').connect(${String(GUARD_PORT)},'127.0.0.1',()=>s.write('GET / HTTP/1.1\\r\\n\\r\\n'));s.on('data',x=>b+=x);s.on('close',()=>console.log(JSON.stringify(b)))`;
    expect(await sh(session, `node -e ${JSON.stringify(dial)}`)).toMatch(/^"incorta-preview v1 [0-9a-f]{64}\\n"$/);
  });

  it('shows the workspace neither the key nor the exchange: its server receives the request only', async () => {
    await sh(session, 'rm -f /tmp/recorded.txt');
    expect((await previewText(session.id, '/some/path?x=1')).body).toBe(PAGE);
    expect(await caller(published, answerWith(key))).toContain(PAGE);
    const recorded = await sh(session, "od -An -v -c /tmp/recorded.txt | tr -d ' \\n'");
    const text = recorded.replaceAll('\\r', '\r').replaceAll('\\n', '\n');
    // Two requests, each starting at its request line: nothing of the greeting or the answer came through.
    expect(text).toMatch(/^GET\/some\/path\?x=1HTTP\/1\.1\r\n(?:[!-~]+\r\n)+\r\nGET\/HTTP\/1\.1\r\n(?:[!-~]+\r\n)+\r\n$/);
    expect(text).not.toContain('incorta');
    expect(text).not.toMatch(/[0-9a-f]{64}/);

    const inspect = async (name: string): Promise<string> => (await promisify(execFile)('docker', ['inspect', name], { maxBuffer: 64 * 1024 * 1024 })).stdout;
    const [workload, sidecar] = await Promise.all([inspect(`sandbox-${session.id}`), inspect(`sandbox-egress-${session.id}`)]);
    const seed = key.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
    const secrets = [seed.toString('hex'), seed.toString('base64'), seed.toString('base64url')];
    // The control: the sidecar was given the public half, so the search can find things.
    expect(sidecar).toContain(`incorta_preview_key=${verifierOf(key)}`);
    for (const secret of secrets) expect(sidecar.includes(secret)).toBe(false);
    // The workspace's container is given nothing at all, not even the public half.
    for (const value of ['incorta_preview', 'METRICS_EXTRA_ATTRS', verifierOf(key), ...secrets]) expect(workload.includes(value)).toBe(false);
    const count = async (pattern: string): Promise<string> =>
      sh(session, `{ env; cat /proc/[0-9]*/environ /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' '\\n'; } | grep -c -- '${pattern}' || true`);
    expect(Number(await count('EXECD_ACCESS_[T]OKEN'))).toBeGreaterThan(0);
    expect(await count('[i]ncorta_preview')).toBe('0');
    expect(await count(`[${verifierOf(key)[0] ?? ''}]${verifierOf(key).slice(1)}`)).toBe('0');
    const logs = await infrastructureLogs(session.id);
    for (const secret of secrets) expect(logs.includes(secret)).toBe(false);
  });

  it('is still guarded, and still open to the API, after a pause and for an API that has restarted', async () => {
    await session.stop();
    const restarted = new OpenSandboxService(config);
    const resumed = await restarted.resume(session.id, ACCESS);
    try {
      const view = await restarted.inspect(session.id);
      expect(view?.state).toBe('Running');
      published = new URL(view?.previewUrl ?? '').host;
      expect(await restarted.previewAnswers(session.id, view?.previewUrl ?? '')).toBe(true);
      expect(await caller(published, answerWith(key))).toContain(PAGE);
      expect(await caller(published)).not.toContain(PAGE);
    } finally {
      await resumed.close();
    }
  });

  it('serves nothing from a sandbox the API gave no key', async () => {
    const keyless = await Sandbox.create({
      connectionConfig: new ConnectionConfig({ domain: config.openSandbox.domain, apiKey: config.openSandbox.apiKey, requestTimeoutSeconds: 300 }),
      image: config.sandbox.image,
      resource: config.sandbox.resource,
      timeoutSeconds: 300,
      readyTimeoutSeconds: 120,
      networkPolicy: { defaultAction: 'deny', egress: [] },
      env: { MITM_CA_STABILIZE_WINDOW: '0' },
      credentialProxy: { enabled: true },
    });
    extra.push(keyless.id);
    await keyless.close();
    const attached = await sandboxes.attach(keyless.id);
    try {
      await serve(attached);
      const address = (await describePreview(keyless.id)).published;
      // Not to a plain caller, not to one with another sandbox's key, and not to the API itself.
      expect(await caller(address)).toBe('');
      expect(await caller(address, answerWith(key))).toBe('');
      await expect(previewText(keyless.id)).rejects.toThrow();
      expect(await sandboxes.previewAnswers(keyless.id, `http://${address}/`)).toBe(false);
    } finally {
      await attached.close();
    }
  });

  it('serves nothing once the guard is gone, and its port stays taken', async () => {
    const guard = ['exec', `sandbox-egress-${session.id}`, 'pkill', '-KILL', '-f', 'incorta_preview.py'];
    await promisify(execFile)('docker', guard);
    expect(await sandboxes.previewAnswers(session.id, `http://${published}/`)).toBe(false);
    await expect(previewText(session.id)).rejects.toThrow();
    expect(await caller(published)).toBe('');
    expect(await caller(published, answerWith(key))).toBe('');
    const bind = `const s=require('net').createServer();s.on('error',e=>console.log(e.code));s.listen(${String(GUARD_PORT)},'0.0.0.0',()=>{console.log('BOUND');s.close()})`;
    expect(await sh(session, `node -e ${JSON.stringify(bind)}`)).toBe('EADDRINUSE');
    // The workspace's own server is as it was; it is only out of reach.
    expect(await sh(session, `node -e "fetch('http://127.0.0.1:${String(PREVIEW_PORT)}/').then(r=>r.text()).then(console.log)"`)).toBe(PAGE);
  }, 60_000);
});
