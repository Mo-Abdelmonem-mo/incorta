import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PREVIEW_PORT } from '../src/sandbox/opensandbox.service.js';
import type { OpenSandboxSession } from '../src/sandbox/opensandbox-session.js';
import { SandboxApiException } from '@alibaba-group/opensandbox';
import {
  HOST_SERVICE_PORTS,
  parseProbe,
  PROBE_CONTROL,
  probeCommand,
  runUnrestricted,
  sandboxes,
  sh,
  tcpProbeCommand,
} from './support/sandbox.js';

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
    // The second sandbox is serving on its address, yet the first cannot reach it: egress is denied.
    const peerIp = await sh(second, "hostname -i | awk '{print $1}'");
    expect(peerIp).toMatch(/^\d{1,3}(\.\d{1,3}){3}$/);
    const probe = parseProbe(await sh(first, probeCommand([`http://${peerIp}:${PREVIEW_PORT}/`])));
    expect(probe.control).toBe(PROBE_CONTROL);
    expect(probe.results).toEqual([expect.stringContaining(' BLOCKED ')]);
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
    const probe = parseProbe(report);
    expect(probe.control).toBe(PROBE_CONTROL);
    expect(probe.results).toHaveLength(7);
    expect(probe.results.filter((line) => line.includes(' BLOCKED '))).toHaveLength(7);
  });

  it('cannot open the host services that an unrestricted container can', async () => {
    // Control: a container without an egress policy reaches the OpenSandbox API, PostgreSQL and Redis.
    const hostIp = await runUnrestricted("getent hosts host.docker.internal | awk '{print $1}'");
    expect(hostIp).toMatch(/^\d{1,3}(\.\d{1,3}){3}$/);
    const open = HOST_SERVICE_PORTS.map((port) => `${port} OPEN`);
    expect((await runUnrestricted(tcpProbeCommand(hostIp, HOST_SERVICE_PORTS))).split('\n')).toEqual(open);

    // The same address and ports from inside a sandbox, by IP so that DNS blocking plays no part.
    const fromSandbox = (await sh(first, tcpProbeCommand(hostIp, HOST_SERVICE_PORTS))).split('\n');
    expect(fromSandbox).toHaveLength(HOST_SERVICE_PORTS.length);
    for (const line of fromSandbox) expect(line).toMatch(/^\d+ CLOSED /);
  });

  it('does not let the workload change its own egress policy or read the credential vault', async () => {
    // The egress sidecar shares the sandbox network namespace and serves its control API on 18080.
    const script =
      "const base='http://127.0.0.1:18080';" +
      "const call=(m,p,b)=>fetch(base+p,{method:m,headers:{'content-type':'application/json'},body:b,signal:AbortSignal.timeout(5000)}).then(r=>m+' '+p+' '+r.status).catch(()=>m+' '+p+' unreachable');" +
      "Promise.all([call('GET','/policy'),call('PATCH','/policy',JSON.stringify([{action:'allow',target:'example.com'}])),call('GET','/credential-vault')]).then(l=>console.log(l.join('\\n')))";
    const report = await sh(first, `node -e ${JSON.stringify(script)}`);
    // The sidecar must answer and refuse. An unreachable port would prove nothing.
    expect(report.split('\n')).toEqual([
      'GET /policy 401',
      'PATCH /policy 401',
      'GET /credential-vault 401',
    ]);
    const probe = parseProbe(await sh(first, probeCommand(['https://example.com/'])));
    expect(probe.control).toBe(PROBE_CONTROL);
    expect(probe.results).toEqual([expect.stringContaining(' BLOCKED ')]);
  });

  it('cannot obtain root through the runtime daemon that listens inside the sandbox', async () => {
    // execd serves its command API on loopback without a token on the Docker runtime.
    // The image runs it as the unprivileged user, so asking it for uid 0 must not work.
    const ask = (identity: object) => {
      const script =
        "fetch('http://127.0.0.1:44772/command',{method:'POST',headers:{'content-type':'application/json'}," +
        `body:JSON.stringify(${JSON.stringify({ command: 'id -u', ...identity })}),signal:AbortSignal.timeout(8000)})` +
        ".then(async r=>console.log(r.status+' '+(await r.text())))";
      return sh(first, `node -e ${JSON.stringify(script)}`);
    };
    // Control: the daemon does answer the workload, and runs commands as the sandbox user.
    const asSelf = await ask({});
    expect(asSelf).toMatch(/^200 /);
    expect(asSelf).toContain('"type":"stdout","text":"1000\\n"');
    // Asking for root is accepted as a request but the command fails without producing output.
    const asRoot = await ask({ uid: 0, gid: 0 });
    expect(asRoot).toMatch(/^200 /);
    expect(asRoot).toContain('"type":"error"');
    expect(asRoot).not.toContain('"type":"stdout"');
    expect(await sh(first, 'ps -o user= -p 1')).toBe('node');
  });

  it('releases the container when a sandbox is destroyed', async () => {
    const temporary = await sandboxes.create({ allowedHosts: [] });
    const id = temporary.id;
    await temporary.destroy();
    await temporary.destroy();
    const gone = await sandboxes.resume(id, { allowedHosts: [] }).catch((error: unknown) => error);
    expect(gone).toBeInstanceOf(SandboxApiException);
    expect(gone).toMatchObject({ statusCode: 404 });
  });
});
