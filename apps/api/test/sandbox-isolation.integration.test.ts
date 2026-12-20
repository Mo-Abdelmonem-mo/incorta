import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PREVIEW_PORT } from '../src/sandbox/opensandbox.service.js';
import type { OpenSandboxSession } from '../src/sandbox/opensandbox-session.js';
import { probeCommand, sandboxes, sh } from './support/sandbox.js';

describe('sandbox isolation', () => {
  let first: OpenSandboxSession;
  let second: OpenSandboxSession;

  beforeAll(async () => {
    [first, second] = await Promise.all([
      sandboxes.create({ allowedHosts: [] }),
      sandboxes.create({ allowedHosts: [] }),
    ]);
  });

  afterAll(async () => {
    await Promise.all([first.destroy(), second.destroy()]);
  });

  it('keeps two workspaces and their preview servers apart', async () => {
    expect(first.id).not.toBe(second.id);
    await first.writeTextFile({ path: 'secret.txt', content: 'only-in-first' });
    expect(await second.readTextFile({ path: 'secret.txt' })).toBeNull();
    expect(await sh(second, 'ls -A /workspace | wc -l')).toBe('0');

    const serve = (session: OpenSandboxSession, body: string) =>
      session.spawn({
        command: `exec node -e "require('http').createServer((q,s)=>s.end('${body}')).listen(${PREVIEW_PORT},'0.0.0.0',()=>console.log('up'))"`,
      });
    for (const [session, body] of [[first, 'app-one'], [second, 'app-two']] as const) {
      await (await serve(session, body)).stdout.getReader().read();
      const endpoint = await session.getPortEndpoint({ port: PREVIEW_PORT });
      expect(await (await fetch(endpoint.url, { headers: { ...endpoint.headers } })).text()).toBe(body);
    }
    // Neither sandbox can reach the other's server over the container network.
    const peerIp = await sh(second, "hostname -i | awk '{print $1}'");
    expect(await sh(first, probeCommand([`http://${peerIp}:${PREVIEW_PORT}/`]))).toContain('BLOCKED');
  });

  it('denies outbound traffic by default, including the host and the management plane', async () => {
    const report = await sh(
      first,
      probeCommand([
        'https://api.anthropic.com/',
        'https://registry.npmjs.org/',
        'https://example.com/',
        'http://host.docker.internal:8090/health',
        'http://172.17.0.1:8090/health',
        'http://10.88.42.1:8090/health',
        'http://169.254.169.254/',
      ]),
    );
    const lines = report.split('\n');
    expect(lines).toHaveLength(7);
    expect(lines.filter((line) => line.endsWith('BLOCKED'))).toHaveLength(7);
  });

  it('does not let the workload change its own egress policy or read the credential vault', async () => {
    // The egress sidecar shares the sandbox network namespace and serves its control API on 18080.
    const script =
      "const base='http://127.0.0.1:18080';" +
      "const call=(m,p,b)=>fetch(base+p,{method:m,headers:{'content-type':'application/json'},body:b,signal:AbortSignal.timeout(5000)}).then(r=>m+' '+p+' '+r.status).catch(()=>m+' '+p+' unreachable');" +
      "Promise.all([call('GET','/policy'),call('PATCH','/policy',JSON.stringify([{action:'allow',target:'example.com'}])),call('GET','/credential-vault')]).then(l=>console.log(l.join('\\n')))";
    const report = await sh(first, `node -e ${JSON.stringify(script)}`);
    const statuses = report.split('\n').map((line) => line.split(' ').at(-1));
    for (const status of statuses) {
      expect(['401', '403', '404', 'unreachable']).toContain(status);
    }
    expect(await sh(first, probeCommand(['https://example.com/']))).toContain('BLOCKED');
  });

  it('cannot obtain root through the runtime daemon that listens inside the sandbox', async () => {
    // execd serves its command API on loopback without a token on the Docker runtime.
    // The image runs it as the unprivileged user, so asking it for uid 0 must not work.
    const script =
      "fetch('http://127.0.0.1:44772/command',{method:'POST',headers:{'content-type':'application/json'}," +
      "body:JSON.stringify({command:'id -u',uid:0,gid:0}),signal:AbortSignal.timeout(8000)})" +
      ".then(async r=>console.log(r.status+' '+(await r.text())))";
    const response = await sh(first, `node -e ${JSON.stringify(script)}`);
    expect(response).not.toMatch(/"text":"0\\n"/);
    expect(await sh(first, 'ps -o user= -p 1')).toBe('node');
  });

  it('releases the container when a sandbox is destroyed', async () => {
    const temporary = await sandboxes.create({ allowedHosts: [] });
    const id = temporary.id;
    await temporary.destroy();
    await temporary.destroy();
    await expect(sandboxes.resume(id, { allowedHosts: [] })).rejects.toThrow();
  });
});
