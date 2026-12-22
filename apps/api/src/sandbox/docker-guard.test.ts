import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { checkContainer, checkVolume, createDockerGuard, type GuardOptions, SCOPE_LABEL } from '../../../../docker-guard/guard.mjs';

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const OTHER_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const SIDECAR = 'a'.repeat(64);
const SANDBOX = 'b'.repeat(64);
const FOREIGN = 'c'.repeat(64);
const EXECD = 'd'.repeat(64);
const VOLUME = `opensandbox-runtime-${ID}`;
const DIGEST = `sha256:${'1'.repeat(64)}`;

const options: GuardOptions = {
  scope: 'test',
  images: { sandbox: ['sandbox:local'], sidecar: ['egress:local'], execd: [`vendor/execd:1@${DIGEST}`] },
  publishHost: '127.0.0.1',
  portMin: 40000,
  portMax: 40999,
};

type Body = Record<string, unknown>;

const sandboxHost = (): Body => ({
  NetworkMode: `container:${SIDECAR}`,
  Binds: [`${VOLUME}:/opt/opensandbox:rw`],
  CapDrop: ['ALL', 'NET_ADMIN'],
  SecurityOpt: ['no-new-privileges=true'],
  PidsLimit: 512,
  Memory: 1024,
  NanoCpus: 1000,
});
const sandbox = (host: Body = {}, top: Body = {}): Body => ({
  Image: 'sandbox:local',
  Cmd: ['sleep', '1'],
  User: null,
  Tty: false,
  Volumes: null,
  Labels: { 'opensandbox.io/id': ID },
  HostConfig: { ...sandboxHost(), ...host },
  ...top,
});
const NO_IPV6 = { 'net.ipv6.conf.all.disable_ipv6': '1', 'net.ipv6.conf.default.disable_ipv6': '1', 'net.ipv6.conf.lo.disable_ipv6': '1' };
const sidecar = (host: Body = {}, top: Body = {}): Body => ({
  Image: 'egress:local',
  HostConfig: { NetworkMode: 'bridge', CapAdd: ['NET_ADMIN'], Sysctls: NO_IPV6, PortBindings: { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '40001' }] }, ...host },
  ...top,
});
const execd = (host: Body = {}, top: Body = {}): Body => ({
  Image: `vendor/execd:1@${DIGEST}`,
  Cmd: ['tail', '-f', '/dev/null'],
  HostConfig: { NetworkMode: 'bridge', ...host },
  ...top,
});
const without = (source: Body, name: string): Body => Object.fromEntries(Object.entries(source).filter(([key]) => key !== name));

describe('Docker guard: what may be created', () => {
  it('passes the three containers the server makes and marks them as its own', () => {
    const made = checkContainer(`sandbox-${ID}`, sandbox(), options);
    expect(made.joins).toBe(SIDECAR);
    expect(made.body).toEqual({
      Image: 'sandbox:local',
      Cmd: ['sleep', '1'],
      Labels: { 'opensandbox.io/id': ID, [SCOPE_LABEL]: 'test' },
      HostConfig: sandboxHost(),
    });
    expect(checkContainer(`sandbox-egress-${ID}`, sidecar(), options).joins).toBeUndefined();
    expect(checkContainer(`sandbox-execd-${ID}`, execd(), options).joins).toBeUndefined();
  });

  it('does not let a request choose the mark', () => {
    const made = checkContainer(`sandbox-${ID}`, sandbox({}, { Labels: { [SCOPE_LABEL]: 'another' } }), options);
    expect(made.body['Labels']).toEqual({ [SCOPE_LABEL]: 'test' });
  });

  const hostFields: Array<[string, Body]> = [
    ['privileged', { Privileged: true }],
    ['privileged, in another case', { privileged: true }],
    ['a mount of the host', { Binds: ['/:/host'] }],
    ['the Docker socket', { Binds: ['/var/run/docker.sock:/var/run/docker.sock'] }],
    ['a volume of another service', { Binds: ['incorta_postgres-data:/data:rw'] }],
    ['the runtime volume of another sandbox', { Binds: [`opensandbox-runtime-${OTHER_ID}:/opt/opensandbox:rw`] }],
    ['a mount in the long form', { Mounts: [{ Type: 'bind', Source: '/', Target: '/host' }] }],
    ['the volumes of another container', { VolumesFrom: [FOREIGN] }],
    ['the host network', { NetworkMode: 'host' }],
    ['the host processes', { PidMode: 'host' }],
    ['the host IPC', { IpcMode: 'host' }],
    ['the host users', { UsernsMode: 'host' }],
    ['the host cgroups', { CgroupnsMode: 'host' }],
    ['a cgroup of its choice', { CgroupParent: '/' }],
    ['a device', { Devices: [{ PathOnHost: '/dev/sda', PathInContainer: '/dev/sda', CgroupPermissions: 'rwm' }] }],
    ['a device rule', { DeviceCgroupRules: ['a *:* rwm'] }],
    ['a device request', { DeviceRequests: [{ Count: -1 }] }],
    ['a kernel capability', { CapAdd: ['SYS_ADMIN'] }],
    ['no system call filter', { SecurityOpt: ['no-new-privileges=true', 'seccomp=unconfined'] }],
    ['no AppArmor profile', { SecurityOpt: ['apparmor=unconfined'] }],
    ['an unprotected /proc', { MaskedPaths: [] }],
    ['a writable /proc/sys', { ReadonlyPaths: [] }],
    ['another runtime', { Runtime: 'other' }],
    ['kernel settings', { Sysctls: { 'net.ipv4.ip_forward': '1' } }],
    ['IPv6 left on', { Sysctls: { ...NO_IPV6, 'net.ipv6.conf.all.disable_ipv6': '0' } }],
    ['a log driver', { LogConfig: { Type: 'syslog', Config: {} } }],
    ['a restart policy', { RestartPolicy: { Name: 'always' } }],
    ['an unlimited number of processes', { PidsLimit: -1 }],
  ];
  it.each(hostFields)('refuses %s', (_what, host) => {
    expect(() => checkContainer(`sandbox-${ID}`, sandbox(host), options)).toThrow(/not allowed/);
    if (!('NetworkMode' in host && host['NetworkMode'] === 'bridge')) {
      expect(() => checkContainer(`sandbox-egress-${ID}`, sidecar(host), options)).toThrow(/not allowed/);
      expect(() => checkContainer(`sandbox-execd-${ID}`, execd(host), options)).toThrow(/not allowed/);
    }
  });

  it.each(['NetworkMode', 'CapDrop', 'SecurityOpt', 'PidsLimit', 'Memory', 'NanoCpus'])('refuses a sandbox without %s', (field) => {
    const body = sandbox({}, { HostConfig: without(sandboxHost(), field) });
    expect(() => checkContainer(`sandbox-${ID}`, body, options)).toThrow(`needs HostConfig.${field}`);
  });

  it('refuses a sandbox on a network of its own, which no sidecar would filter', () => {
    expect(() => checkContainer(`sandbox-${ID}`, sandbox({ NetworkMode: 'bridge' }), options)).toThrow(/NetworkMode/);
  });

  it.each<[string, Body]>([
    ['a second host section in another case', { hostconfig: { Privileged: true } }],
    ['the labels of a Compose service', { Labels: { 'com.docker.compose.service': 'postgres' } }],
    ['a user', { User: '0' }],
    ['a volume', { Volumes: { '/x': {} } }],
    ['a network', { NetworkingConfig: { EndpointsConfig: { host: {} } } }],
    ['a health check', { Healthcheck: { Test: ['CMD', 'x'] } }],
    ['an image that is not on the list', { Image: 'alpine' }],
    ['the image of a sidecar', { Image: 'egress:local' }],
  ])('refuses a sandbox with %s', (_what, top) => {
    expect(() => checkContainer(`sandbox-${ID}`, sandbox({}, top), options)).toThrow(/not allowed|image/);
  });

  it('keeps NET_ADMIN to the sidecar image and its own program', () => {
    expect(() => checkContainer(`sandbox-egress-${ID}`, sidecar({}, { Image: 'sandbox:local' }), options)).toThrow(/image/);
    expect(() => checkContainer(`sandbox-egress-${ID}`, sidecar({}, { Cmd: ['sh'] }), options)).toThrow(/not allowed/);
    expect(() => checkContainer(`sandbox-egress-${ID}`, sidecar({}, { Entrypoint: ['sh'] }), options)).toThrow(/not allowed/);
    expect(() => checkContainer(`sandbox-execd-${ID}`, execd({}, { Cmd: ['sh'] }), options)).toThrow(/not allowed/);
  });

  it.each<[string, unknown]>([
    ['every address', { '8080/tcp': [{ HostIp: '0.0.0.0', HostPort: '40001' }] }],
    ['no address', { '8080/tcp': [{ HostPort: '40001' }] }],
    ['a port outside the range', { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '80' }] }],
    ['a port Docker chooses', { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }] }],
    ['another port of the sidecar', { '22/tcp': [{ HostIp: '127.0.0.1', HostPort: '40001' }] }],
    ['a second address', { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '40001' }, { HostIp: '0.0.0.0', HostPort: '40001' }] }],
  ])('refuses to publish on %s', (_what, PortBindings) => {
    expect(() => checkContainer(`sandbox-egress-${ID}`, sidecar({ PortBindings }), options)).toThrow(/PortBindings/);
  });

  it.each([null, '', 'postgres', `sandbox-${ID}-x`, 'sandbox-..', `x-sandbox-${ID}`])('refuses the name %j', (name) => {
    expect(() => checkContainer(name, sandbox(), options)).toThrow(/name/);
  });

  it.each([null, [], 'text', 1])('refuses the body %j', (body) => {
    expect(() => checkContainer(`sandbox-${ID}`, body, options)).toThrow();
  });

  it('makes plain volumes only: a driver option can turn a volume into any path of the host', () => {
    expect(checkVolume({ Name: VOLUME, Driver: null, DriverOpts: {} }, options)).toEqual({ Name: VOLUME, Labels: { [SCOPE_LABEL]: 'test' } });
    for (const body of [
      { Name: VOLUME, DriverOpts: { type: 'none', o: 'bind', device: '/' } },
      { Name: VOLUME, driveropts: { type: 'none', o: 'bind', device: '/' } },
      { Name: VOLUME, Driver: 'other' },
      { Name: VOLUME, Labels: { 'com.docker.compose.volume': 'postgres-data' } },
      { Name: 'incorta_postgres-data' },
      {},
    ]) {
      expect(() => checkVolume(body, options)).toThrow();
    }
  });

  it('names the same images and ports as the configuration of the server', () => {
    const compose = readFileSync(new URL('../../../../docker-compose.yml', import.meta.url), 'utf8');
    const value = (pattern: RegExp): string | undefined => pattern.exec(compose)?.[1];
    expect(value(/EXECD_IMAGE: "([^"]+)"/)).toBe(value(/execd_image = "([^"]+)"/));
    expect(value(/EGRESS_IMAGE: (\$\{OPENSANDBOX_EGRESS_IMAGE\S+)/)).toBe(value(/\n +image = "([^"]+)"/));
    expect(value(/PORT_MIN: "(\d+)"/)).toBe(value(/port_range_min = (\d+)/));
    expect(value(/PORT_MAX: "(\d+)"/)).toBe(value(/port_range_max = (\d+)/));
    expect(value(/PUBLISH_HOST: (\S+)/)).toBe(value(/publish_host = "([^"]+)"/));
  });
});

describe('Docker guard: what reaches Docker', () => {
  /** A stand-in for Docker that holds two containers of the guard, one of its execd kind and a foreign one. */
  const known: Record<string, { name: string; scope?: string }> = {
    [SIDECAR]: { name: `sandbox-egress-${ID}`, scope: 'test' },
    [SANDBOX]: { name: `sandbox-${ID}`, scope: 'test' },
    [EXECD]: { name: `sandbox-execd-${ID}`, scope: 'test' },
    [FOREIGN]: { name: `sandbox-${OTHER_ID}` },
  };
  const seen: Array<{ call: string; body: string }> = [];
  /** What the stand-in answers to a start, when it is to fail. */
  let startError: string | undefined;
  let docker: Server;
  let guard: Server;
  let work: string;
  let guardPort: number;

  const listen = (server: Server, on: string | number): Promise<void> =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(typeof on === 'number' ? { port: on, host: '127.0.0.1' } : { path: on }, () => {
        resolve();
      });
    });
  const text = async (message: IncomingMessage): Promise<string> => {
    let all = '';
    for await (const chunk of message) all += String(chunk);
    return all;
  };
  const call = (method: string, path: string, body?: unknown): Promise<{ status: number; body: string }> =>
    new Promise((resolve, reject) => {
      const outgoing = request({ host: '127.0.0.1', port: guardPort, method, path }, (response) => {
        text(response).then((received) => {
          resolve({ status: response.statusCode ?? 0, body: received });
        }, reject);
      });
      outgoing.once('error', reject);
      outgoing.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
    });
  /** The calls Docker received beyond the look-ups of a container or volume by the guard itself. */
  const acted = (): string[] => seen.map((item) => item.call).filter((item) => !/^GET \S+(\/json|\/volumes\/[^/]+)$/.test(item));

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), 'incorta-guard-'));
    const dockerSocket = process.platform === 'win32' ? `\\\\.\\pipe\\incorta-guard-${process.pid}` : join(work, 'docker.sock');
    docker = createServer((req, res) => {
      void text(req).then((body) => {
        seen.push({ call: `${req.method} ${req.url}`, body });
        const reference = /^\/v1\.52\/containers\/([^/?]+)\/json$/.exec(req.url ?? '')?.[1];
        const found = Object.entries(known).find(([id, item]) => id === reference || item.name === reference);
        if (reference !== undefined && found === undefined) return void res.writeHead(404).end('{}');
        res.setHeader('content-type', 'application/json');
        if (found !== undefined) {
          const [id, item] = found;
          return void res.end(JSON.stringify({ Id: id, Name: `/${item.name}`, Config: { Labels: item.scope === undefined ? {} : { [SCOPE_LABEL]: item.scope } } }));
        }
        if (startError !== undefined && req.url?.endsWith('/start') === true) return void res.writeHead(500).end(JSON.stringify({ message: startError }));
        if (req.url?.endsWith('/info') === true) return void res.end(JSON.stringify({ OSType: 'linux', Architecture: 'x86_64', Name: 'the-host' }));
        if (req.url?.includes('/images/') === true) return void res.end(JSON.stringify({ Id: 'x', Os: 'linux', Architecture: 'amd64', Config: { Env: ['SECRET=1'] } }));
        if (req.url?.includes('/volumes/opensandbox') === true) return void res.end(JSON.stringify({ Labels: { [SCOPE_LABEL]: req.url.includes(ID) ? 'test' : 'other' } }));
        res.end('{}');
      });
    });
    await listen(docker, dockerSocket);
    guard = createDockerGuard({ ...options, dockerSocket });
    await listen(guard, 0);
    const address = guard.address();
    guardPort = typeof address === 'object' && address !== null ? address.port : 0;
  });
  afterAll(() => {
    guard.close();
    docker.close();
    rmSync(work, { recursive: true, force: true });
  });
  beforeEach(() => {
    seen.length = 0;
    startError = undefined;
  });

  it('sends the checked body, not the one it received', async () => {
    // Two equal names: a reader that takes the first and one that takes the last disagree.
    const twice = JSON.stringify(sandbox()).replace('"HostConfig":', '"HostConfig":{"Privileged":true},"HostConfig":');
    expect((await call('POST', `/v1.52/containers/create?name=sandbox-${ID}`, twice)).status).toBe(200);
    expect(seen.at(-1)?.call).toBe(`POST /v1.52/containers/create?name=sandbox-${ID}`);
    expect(JSON.parse(seen.at(-1)?.body ?? '')).toEqual(checkContainer(`sandbox-${ID}`, sandbox(), options).body);
  });

  it('joins a sandbox to a sidecar of its own only', async () => {
    for (const target of [FOREIGN, SANDBOX, 'e'.repeat(64)]) {
      const answer = await call('POST', `/v1.52/containers/create?name=sandbox-${ID}`, sandbox({ NetworkMode: `container:${target}` }));
      expect([403, 404]).toContain(answer.status);
    }
    expect(acted()).toEqual([]);
  });

  it('mounts only a volume it made, even under the right name', async () => {
    const theirs = sandbox({ Binds: [`opensandbox-runtime-${OTHER_ID}:/opt/opensandbox:rw`] });
    expect((await call('POST', `/v1.52/containers/create?name=sandbox-${OTHER_ID}`, theirs)).status).toBe(404);
    expect(acted()).toEqual([]);
  });

  it('acts on its own containers, by their full id', async () => {
    expect((await call('POST', `/v1.52/containers/sandbox-${ID}/start`)).status).toBe(200);
    expect((await call('POST', `/v1.52/containers/${SANDBOX}/stop?t=9&signal=x`)).status).toBe(200);
    expect((await call('POST', `/v1.52/containers/${SANDBOX}/pause`)).status).toBe(200);
    expect((await call('POST', `/v1.52/containers/${SANDBOX}/unpause`)).status).toBe(200);
    expect((await call('DELETE', `/v1.52/containers/${SANDBOX}?v=False&link=True&force=True`)).status).toBe(200);
    expect((await call('PUT', `/v1.52/containers/${SANDBOX}/archive?path=/opt`, 'tar')).status).toBe(200);
    expect((await call('GET', `/v1.52/containers/${EXECD}/archive?path=/execd`)).status).toBe(200);
    expect(acted()).toEqual([
      `POST /v1.52/containers/${SANDBOX}/start`,
      `POST /v1.52/containers/${SANDBOX}/stop?t=9`,
      `POST /v1.52/containers/${SANDBOX}/pause`,
      `POST /v1.52/containers/${SANDBOX}/unpause`,
      `DELETE /v1.52/containers/${SANDBOX}?force=1`,
      `PUT /v1.52/containers/${SANDBOX}/archive?path=%2Fopt`,
      `GET /v1.52/containers/${EXECD}/archive?path=%2Fexecd`,
    ]);
  });

  it('treats a container it did not make as missing', async () => {
    for (const reference of [FOREIGN, `sandbox-${OTHER_ID}`]) {
      for (const [method, action] of [['GET', '/json'], ['POST', '/start'], ['POST', '/stop'], ['POST', '/kill'], ['POST', '/pause'], ['POST', '/unpause'], ['DELETE', ''], ['PUT', '/archive?path=/'], ['GET', '/archive?path=/']] as const) {
        expect((await call(method, `/v1.52/containers/${reference}${action}`)).status, `${method} ${action}`).toBe(404);
      }
    }
    expect((await call('DELETE', `/v1.52/volumes/opensandbox-runtime-${OTHER_ID}`)).status).toBe(404);
    expect(acted()).toEqual([]);
  });

  it('lists only what carries its mark', async () => {
    await call('GET', '/v1.52/containers/json?all=1&limit=-1&size=0');
    await call('GET', `/v1.52/containers/json?all=1&filters=${encodeURIComponent('{"label":["opensandbox.io/id"]}')}`);
    const filters = seen.map((item) => new URL(item.call.split(' ')[1] ?? '', 'http://docker').searchParams.get('filters'));
    expect(filters).toEqual([`{"label":["${SCOPE_LABEL}=test"]}`, `{"label":["opensandbox.io/id","${SCOPE_LABEL}=test"]}`]);
  });

  it('tells nothing about the host, or about an image known only by its id, but the platform', async () => {
    expect(JSON.parse((await call('GET', '/v1.52/info')).body)).toEqual({ OSType: 'linux', Architecture: 'x86_64' });
    const byId = await call('GET', `/v1.52/images/${'f'.repeat(64)}/json`);
    expect(JSON.parse(byId.body)).toEqual({ Id: 'x', Os: 'linux', Architecture: 'amd64' });
  });

  it('pulls only an image pinned by digest', async () => {
    // As the server's client library asks: it leaves the tag out of the name when there is a digest.
    expect((await call('POST', `/v1.52/images/create?tag=${encodeURIComponent(DIGEST)}&fromImage=vendor%2Fexecd&platform=linux%2Famd64`)).status).toBe(200);
    expect(acted()).toHaveLength(1);
    expect(acted()[0]).toContain(`fromImage=vendor%2Fexecd&tag=${encodeURIComponent(DIGEST)}`);
    for (const query of ['fromImage=egress&tag=local', 'fromImage=alpine&tag=latest', 'fromSrc=http://x/y.tar', `fromImage=vendor/other&tag=${DIGEST}`, `fromImage=vendor/execd&tag=sha256:${'0'.repeat(64)}`, 'fromImage=vendor/execd&tag=1', 'fromImage=vendor/execd']) {
      expect((await call('POST', `/v1.52/images/create?${query}`)).status, query).toBe(403);
    }
    expect(acted()).toHaveLength(1);
  });

  it.each([
    ['POST', `/v1.52/containers/${SANDBOX}/exec`],
    ['POST', `/v1.52/containers/${FOREIGN}/exec`],
    ['POST', `/v1.52/exec/${SANDBOX}/start`],
    ['POST', `/v1.52/containers/${SANDBOX}/attach`],
    ['POST', `/v1.52/containers/${SANDBOX}/rename?name=x`],
    ['POST', '/v1.52/build'],
    ['POST', '/v1.52/commit?container=x'],
    ['POST', '/v1.52/images/load'],
    ['POST', '/v1.52/images/egress:local/tag?repo=sandbox&tag=local'],
    ['DELETE', '/v1.52/images/egress:local'],
    ['GET', '/v1.52/images/alpine/json'],
    ['GET', '/v1.52/volumes'],
    ['GET', '/v1.52/volumes/incorta_postgres-data'],
    ['POST', '/v1.52/networks/create'],
    ['POST', '/v1.52/swarm/init'],
    ['POST', '/v1.52/plugins/pull'],
    ['GET', '/v1.52/events'],
    ['POST', '/v1.52/session'],
    ['GET', `/v1.52/containers/${SANDBOX}/../${FOREIGN}/json`],
    ['GET', `/v1.52/containers/%2e%2e/${FOREIGN}/json`],
    ['GET', '//v1.52/containers/json'],
    ['GET', `/v1.52/containers/${SANDBOX}/archive?path=/`],
    ['PUT', `/v1.52/containers/${EXECD}/archive?path=/`],
  ])('refuses %s %s', async (method, path) => {
    expect((await call(method, path)).status).toBe(403);
    expect(acted()).toEqual([]);
  });

  it('never changes the limits of a sandbox', async () => {
    const update = `/v1.52/containers/${SANDBOX}/update`;
    expect((await call('POST', update, { Labels: { 'opensandbox.io/expires-at': 'later' } })).status).toBe(200);
    expect((await call('POST', update, { Labels: {}, PidsLimit: -1 })).status).toBe(403);
    expect((await call('POST', `/v1.52/containers/${FOREIGN}/update`, { Labels: {} })).status).toBe(404);
    expect(acted()).toEqual([]);
  });

  it('says of a taken port what the server tries another one for, when Docker is rootless', async () => {
    const start = `/v1.52/containers/${SIDECAR}/start`;
    // The answer of a rootless Docker 29 with slirp4netns, for a port held by a program or a connection.
    startError = 'error while calling RootlessKit PortManager.AddPort(): reply.Error: map[desc:bad request: add_hostfwd: slirp_add_hostfwd failed]';
    const taken = await call('POST', start);
    expect(taken.status).toBe(500);
    expect(JSON.parse(taken.body)).toEqual({ message: `${startError}: address already in use` });
    startError = 'no space left on device';
    expect(await call('POST', start)).toEqual({ status: 500, body: JSON.stringify({ message: startError }) });
  });

  it('refuses a body where none belongs, and one that is not JSON or too large', async () => {
    expect((await call('POST', `/v1.52/containers/${SANDBOX}/start`, { HostConfig: { Privileged: true } })).status).toBe(403);
    expect((await call('POST', `/v1.52/containers/create?name=sandbox-${ID}`, '{')).status).toBe(400);
    expect((await call('POST', `/v1.52/containers/create?name=sandbox-${ID}`, ' '.repeat(1024 * 1024 + 1))).status).toBe(413);
    expect(acted()).toEqual([]);
  });

  it('drops a connection that asks to leave HTTP', async () => {
    const outcome = await new Promise<string>((resolve) => {
      const outgoing = request({ host: '127.0.0.1', port: guardPort, method: 'POST', path: `/v1.52/containers/${SANDBOX}/start`, headers: { connection: 'Upgrade', upgrade: 'tcp' } });
      outgoing.once('error', () => {
        resolve('closed');
      });
      outgoing.once('response', () => {
        resolve('answered');
      });
      outgoing.once('upgrade', () => {
        resolve('upgraded');
      });
      outgoing.end();
    });
    expect(outcome).toBe('closed');
    expect(seen).toEqual([]);
  });
});
