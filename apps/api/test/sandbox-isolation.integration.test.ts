import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PREVIEW_PORT } from '../src/sandbox/opensandbox.service.js';
import type { OpenSandboxSession } from '../src/sandbox/opensandbox-session.js';
import { SandboxApiException } from '@alibaba-group/opensandbox';
import {
  HOST_SERVICE_PORTS,
  inspectContainer,
  parseProbe,
  previewText,
  PROBE_CONTROL,
  probeCommand,
  runUnrestricted,
  sandboxes,
  sh,
  tcpProbeCommand,
  webThroughPortFilter,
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
      // Each is read past its own guard, with its own key; a plain request to the published port gets no page.
      expect(await previewText(session.id)).toEqual({ status: 200, body });
      const endpoint = await session.getPortEndpoint({ port: PREVIEW_PORT });
      expect(await fetch(endpoint.url, { headers: { ...endpoint.headers } }).then((response) => response.text(), () => 'refused')).toBe('refused');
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

  it('is confined by the container runtime, as configured on the host', async () => {
    const { Config, HostConfig, Mounts } = await inspectContainer(first.id);
    expect(Config.User).toBe('node');
    expect(HostConfig.Privileged).toBe(false);
    expect(HostConfig.CapAdd ?? []).toEqual([]);
    // Every capability is dropped; the runtime also names NET_ADMIN explicitly.
    expect(HostConfig.CapDrop).toContain('ALL');
    expect(HostConfig.SecurityOpt).toEqual(['no-new-privileges=true']);
    expect(HostConfig.Devices ?? []).toEqual([]);
    // One CPU, 2 GiB and 512 processes.
    expect(HostConfig.NanoCpus).toBe(1_000_000_000);
    expect(HostConfig.Memory).toBe(2 * 1024 ** 3);
    expect(HostConfig.PidsLimit).toBe(512);
    // Its network is the egress sidecar's, never the host's, and it shares no other host namespace.
    expect(HostConfig.NetworkMode).toMatch(/^container:[0-9a-f]{64}$/);
    expect(HostConfig.PidMode).toBe('');
    expect(['', 'private']).toContain(HostConfig.IpcMode);
    // No host directory and no Docker socket: only the runtime's own per-sandbox volume.
    expect(Mounts.map((mount) => [mount.Type, mount.Name, mount.Destination])).toEqual([
      ['volume', `opensandbox-runtime-${first.id}`, '/opt/opensandbox'],
    ]);
    // The same limits as the kernel enforces them, read from inside.
    expect(await sh(first, 'cat /sys/fs/cgroup/cpu.max /sys/fs/cgroup/memory.max /sys/fs/cgroup/pids.max')).toBe(
      ['100000 100000', String(2 * 1024 ** 3), '512'].join('\n'),
    );
  });

  it('cannot open the host services that an unrestricted container can', async () => {
    // Control: a container without an egress policy reaches the OpenSandbox API, PostgreSQL, Redis and the object store.
    const hostIp = await runUnrestricted("getent ahostsv4 host.docker.internal | awk 'NR==1{print $1}'");
    expect(hostIp).toMatch(/^\d{1,3}(\.\d{1,3}){3}$/);
    // Not on native Linux: there a port published on loopback is out of reach of every container. In an account with a
    // Docker of its own (rootless) that account's containers do reach it.
    const rootless = execFileSync('docker', ['info', '--format', '{{.SecurityOptions}}'], { encoding: 'utf8' }).includes('name=rootless');
    const control = (await runUnrestricted(tcpProbeCommand(hostIp, HOST_SERVICE_PORTS))).split('\n').map((line) => line.split(' ').slice(0, 2).join(' '));
    expect(control).toEqual(HOST_SERVICE_PORTS.map((port) => `${port} ${process.platform === 'linux' && !rootless ? 'CLOSED' : 'OPEN'}`));

    // The same address and ports from inside a sandbox, by IP so that DNS blocking plays no part.
    const fromSandbox = (await sh(first, tcpProbeCommand(hostIp, HOST_SERVICE_PORTS))).split('\n');
    expect(fromSandbox).toHaveLength(HOST_SERVICE_PORTS.length);
    for (const line of fromSandbox) expect(line).toMatch(/^\d+ CLOSED /);
  });

  it('closes the web ports of the DNS server, which OpenSandbox leaves open: often a router', async () => {
    expect(await webThroughPortFilter(false)).toBe('REACHED 200');
    expect(await webThroughPortFilter(true)).toBe('BLOCKED');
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
    // execd serves its command API on loopback too. It demands this sandbox's access token,
    // which the workload does not have: it holds only a hash of it. The daemon also runs as the
    // unprivileged user, so even with the token nothing in here could be run as root.
    const ask = (identity: object) => {
      const script =
        "fetch('http://127.0.0.1:44772/command',{method:'POST',headers:{'content-type':'application/json'}," +
        `body:JSON.stringify(${JSON.stringify({ command: 'id -u', ...identity })}),signal:AbortSignal.timeout(8000)})` +
        ".then(async r=>console.log(r.status+' '+(await r.text())))";
      return sh(first, `node -e ${JSON.stringify(script)}`);
    };
    expect(await ask({})).toMatch(/^401 /);
    const asRoot = await ask({ uid: 0, gid: 0 });
    expect(asRoot).toMatch(/^401 /);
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
