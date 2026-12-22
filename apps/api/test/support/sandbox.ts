import { execFile } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { promisify } from 'node:util';
import { SandboxApiException } from '@alibaba-group/opensandbox';
import { loadAppConfig } from '../../src/config/app-config.js';
import type { OpenSandboxSession } from '../../src/sandbox/opensandbox-session.js';
import { OpenSandboxService, type SandboxAccess } from '../../src/sandbox/opensandbox.service.js';
import './env.js';

const config = loadAppConfig();

/** The one name a test sandbox may be allowed to reach: this machine, where the stand-ins listen. */
export const TEST_DESTINATION = 'host.docker.internal';

/**
 * The sandbox service every test uses. It refuses to open a sandbox towards anything but this
 * machine, so a test that is wired wrongly fails here instead of reaching a provider: egress is
 * denied by default, and no test can widen it past the local stand-in.
 */
class TestSandboxes extends OpenSandboxService {
  override create(access: SandboxAccess, abortSignal?: AbortSignal, metadata?: Record<string, string>): Promise<OpenSandboxSession> {
    return Promise.resolve().then(() => super.create(localOnly(access), abortSignal, metadata));
  }

  override resume(sandboxId: string, access: SandboxAccess): Promise<OpenSandboxSession> {
    return Promise.resolve().then(() => super.resume(sandboxId, localOnly(access)));
  }
}

function localOnly(access: SandboxAccess): SandboxAccess {
  const hosts = [...access.allowedHosts, ...(access.credentialPolicy === undefined ? [] : [access.credentialPolicy.host])];
  const foreign = hosts.filter((host) => host !== TEST_DESTINATION);
  if (foreign.length > 0) throw new Error(`A test sandbox may only reach ${TEST_DESTINATION}; refused: ${foreign.join(', ')}.`);
  return access;
}

export const sandboxes: OpenSandboxService = new TestSandboxes(config);

/** Names of the credential rules stored for a sandbox, read through the trusted management API. */
export async function credentialRules(
  sandboxId: string,
): Promise<{ credentials: string[]; bindings: string[] }> {
  // The vault is reached through the sandbox's command service, which asks for its access token.
  const handle = await sandboxes.connect(sandboxId);
  try {
    // A sandbox that has never held a credential has no vault at all.
    const list = <T>(items: Promise<T[]>): Promise<T[]> =>
      items.catch((error: unknown) => {
        if (error instanceof SandboxApiException && error.statusCode === 404) return [];
        throw error;
      });
    const [credentials, bindings] = await Promise.all([
      list(handle.credentialVault.listCredentials()),
      list(handle.credentialVault.listBindings()),
    ]);
    return {
      credentials: credentials.map((item) => item.name),
      bindings: bindings.map((item) => item.name),
    };
  } finally {
    await handle.close();
  }
}

/** Runs a shell command as the sandbox user and returns trimmed stdout. */
export async function sh(session: OpenSandboxSession, command: string): Promise<string> {
  const result = await session.run({ command });
  return result.stdout.trim();
}

/**
 * One GET to a sandbox's preview port, made the way the API makes it: past the guard in front of
 * the port. A plain request to the published port gets no page (`sandbox-access.integration.test.ts`).
 */
export async function previewText(sandboxId: string, path = '/'): Promise<{ status: number; body: string }> {
  const view = await sandboxes.inspect(sandboxId);
  if (view === undefined) throw new Error(`Sandbox ${sandboxId} no longer exists.`);
  const { hostname, port } = new URL(view.previewUrl);
  const connect = sandboxes.previewConnect(sandboxId);
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: hostname, port, path, timeout: 15_000, ...(connect === undefined ? { agent: false } : { createConnection: connect }) });
    request.on('timeout', () => request.destroy(new Error('The preview port did not answer in time.')));
    request.on('error', reject);
    request.on('response', (response) => {
      const parts: Buffer[] = [];
      response.on('data', (part: Buffer) => parts.push(part));
      response.on('error', reject);
      response.on('end', () => {
        resolve({ status: response.statusCode ?? 0, body: Buffer.concat(parts).toString('utf8') });
      });
    });
    request.end();
  });
}

/** Host ports of the local OpenSandbox API, PostgreSQL, Redis and the object store: real listeners to probe. */
export const HOST_SERVICE_PORTS: ReadonlyArray<number> = [
  Number(config.openSandbox.domain.split(':')[1]),
  Number(new URL(config.databaseUrl).port),
  Number(new URL(config.redisUrl).port),
  ...(config.objectStore === undefined ? [] : [Number(new URL(config.objectStore.endpoint).port)]),
];

/** A Node one-liner that prints `<port> OPEN` or `<port> CLOSED <reason>` for each TCP port. */
export function tcpProbeCommand(host: string, ports: ReadonlyArray<number>): string {
  const script =
    `Promise.all(${JSON.stringify(ports)}.map(p=>new Promise(d=>{` +
    `const s=require('net').connect({host:${JSON.stringify(host)},port:p,timeout:5000},()=>{s.destroy();d(p+' OPEN')});` +
    `s.on('error',e=>d(p+' CLOSED '+e.code));s.on('timeout',()=>{s.destroy();d(p+' CLOSED TIMEOUT')})})))` +
    `.then(l=>console.log(l.join('\\n')))`;
  return `node -e ${JSON.stringify(script)}`;
}

/**
 * Runs a shell command in a plain container of the sandbox image, outside OpenSandbox and
 * without any egress policy. Used as the control for "blocked" results.
 */
export async function runUnrestricted(command: string): Promise<string> {
  const { stdout } = await promisify(execFile)('docker', [
    'run', '--rm', '--add-host', 'host.docker.internal:host-gateway', '--entrypoint', 'sh', config.sandbox.image, '-c', command,
  ]);
  return stdout.trim();
}

/**
 * Asks a web server on port 80 of another container from inside the egress sidecar's port filter,
 * with that server or some other address as the DNS server the sidecar was given.
 */
export async function webThroughPortFilter(asResolver: boolean): Promise<string> {
  const docker = async (...args: string[]): Promise<string> => (await promisify(execFile)('docker', args)).stdout.trim();
  const web = await docker('run', '--detach', '--rm', '--entrypoint', 'node', config.sandbox.image, '-e', `require('http').createServer((q,r)=>r.end('ok')).listen(80,'0.0.0.0')`);
  try {
    const address = await docker('inspect', '--format', '{{.NetworkSettings.Networks.bridge.IPAddress}}', web);
    const probe =
      `import time,urllib.request\nfor attempt in range(5):\n try:\n  print('REACHED',urllib.request.urlopen('http://${address}/',timeout=2).status);break\n` +
      ` except Exception: time.sleep(0.5)\nelse: print('BLOCKED')`;
    const output = await docker(
      'run', '--rm', '--cap-add', 'NET_ADMIN', '--dns', asResolver ? address : '192.0.2.53',
      '--env', 'OPENSANDBOX_EGRESS_RULES={"defaultAction":"deny","egress":[]}', '--entrypoint', 'python3',
      process.env['OPENSANDBOX_EGRESS_IMAGE'] ?? 'incorta-egress:local', '/opt/incorta_ports.py', '/usr/bin/env', 'python3', '-c', probe,
    );
    return output.split('\n').find((line) => /^(REACHED|BLOCKED)/.test(line)) ?? output;
  } finally {
    await docker('rm', '--force', web);
  }
}

/** The container's settings as the Docker daemon holds them, which the workload cannot alter or misreport. */
export async function inspectContainer(sandboxId: string): Promise<{
  Config: { User: string };
  HostConfig: {
    Privileged: boolean;
    CapAdd: string[] | null;
    CapDrop: string[] | null;
    SecurityOpt: string[] | null;
    NanoCpus: number;
    Memory: number;
    PidsLimit: number;
    NetworkMode: string;
    PidMode: string;
    IpcMode: string;
    Devices: unknown[] | null;
  };
  Mounts: Array<{ Type: string; Name?: string; Source: string; Destination: string }>;
}> {
  const { stdout } = await promisify(execFile)('docker', ['inspect', `sandbox-${sandboxId}`]);
  const [container] = JSON.parse(stdout) as [Awaited<ReturnType<typeof inspectContainer>>];
  return container;
}

/**
 * Everything the trusted containers around a sandbox have logged: its egress sidecar, which
 * handles the credential, and the OpenSandbox server.
 */
export async function infrastructureLogs(sandboxId: string): Promise<string> {
  const logs = async (container: string): Promise<string> => {
    const { stdout, stderr } = await promisify(execFile)('docker', ['logs', container], { maxBuffer: 256 * 1024 * 1024 });
    return stdout + stderr;
  };
  const sidecar = await logs(`sandbox-egress-${sandboxId}`);
  if (sidecar.length === 0) throw new Error('The egress sidecar logged nothing, so its log proves nothing.');
  return sidecar + (await logs('incorta-opensandbox-1'));
}

/** First line of every probe report: proves the probe itself can make a request. */
export const PROBE_CONTROL = 'control REACHED 200';

/**
 * A Node one-liner that reports whether each URL is reachable from inside a sandbox.
 * It first requests a server it starts on loopback, so a broken probe cannot read as "blocked".
 * Each later line is `<url> REACHED <status>` or `<url> BLOCKED <error code>`.
 */
export function probeCommand(urls: ReadonlyArray<string>): string {
  const script =
    `const get=(n,u)=>fetch(u,{signal:AbortSignal.timeout(6000)})` +
    `.then(r=>n+' REACHED '+r.status).catch(e=>n+' BLOCKED '+(e.cause?.code??e.name));` +
    `const s=require('http').createServer((q,r)=>r.end('ok')).listen(0,'127.0.0.1',async()=>{` +
    `const l=[await get('control','http://127.0.0.1:'+s.address().port+'/')];s.close();` +
    `l.push(...await Promise.all(${JSON.stringify(urls)}.map(u=>get(u,u))));console.log(l.join('\\n'))})`;
  return `node -e ${JSON.stringify(script)}`;
}

/** Splits a probe report into its control line and one result per URL. */
export function parseProbe(report: string): { control: string | undefined; results: string[] } {
  const [control, ...results] = report.split('\n');
  return { control, results };
}

/**
 * Counts occurrences of a value anywhere the workload could look: environment and arguments of
 * every process, and files. The pattern is written so that it cannot match its own command line.
 */
export const countInSandbox = (session: OpenSandboxSession, value: string): Promise<string> => {
  const pattern = `[${value[0] ?? ''}]${value.slice(1)}`;
  return sh(
    session,
    `{ env; cat /proc/[0-9]*/environ /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' '\\n'; ` +
      `grep -rhs -- '${pattern}' /workspace /home/node /tmp /etc /opt/opensandbox 2>/dev/null; } | grep -c -- '${pattern}' || true`,
  );
};

/** For tests that build the agent runner themselves and want every sandbox created on demand. */
export const NO_POOL = { take: () => Promise.resolve(undefined) };

/** A file that is not in the workspace, which a workspace link points at: it must not travel with the workspace. */
export const FIXTURE_OUTSIDE = '/home/node/outside-the-workspace.txt';
const FIXTURE_LONG = 'a-directory-with-a-long-name-0123456789/'.repeat(3);
/**
 * A shell command that fills `/workspace` with what a saved or moved workspace has to keep:
 * nested and empty directories, a few megabytes that do not compress, bytes that are not text,
 * an executable, names with a space, a quote and non-ASCII characters, a path too long for one
 * tar header, a hard link, and symbolic links to inside and outside the workspace.
 */
export const FIXTURE_COMMAND = [
  'cd /workspace',
  `mkdir -p src/deep/er "with space" empty-dir/inner-empty ${FIXTURE_LONG}`,
  'printf "export {};\\n" > src/index.ts',
  'head -c 3145728 /dev/urandom > src/deep/er/blob.bin',
  'printf "\\000\\001\\377\\376\\200\\000tail" > src/deep/bytes.bin',
  'printf "#!/bin/sh\\necho ran-\\$1\\n" > run.sh',
  'chmod 750 run.sh',
  'printf "quoted" > "with space/it\'s.txt"',
  'printf "unicode" > "naïve-文件-✓.txt"',
  `printf "deep" > ${FIXTURE_LONG}a-file-with-a-long-name-0123456789.txt`,
  ': > empty-file',
  'ln -s src/index.ts latest',
  'ln -s /usr/bin/python3 interpreter',
  'ln src/index.ts hard.ts',
  `printf "outside" > ${FIXTURE_OUTSIDE}`,
  `ln -s ${FIXTURE_OUTSIDE} escape`,
].join(' && ');
/**
 * Everything in `/workspace` as text: kind, mode, size, link target and name of every entry,
 * the SHA-256 of every file, and which names share a file. Equal output means equal workspaces.
 */
export const LISTING_COMMAND =
  `cd /workspace && find . -mindepth 1 -printf '%y %m %s %l %p\\n' | LC_ALL=C sort && find . -type f -exec sha256sum {} + | LC_ALL=C sort -k2` +
  ` && find . -type f -links +1 -printf 'links=%n %p\\n' | LC_ALL=C sort`;

const SANDBOX_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The two containers of one sandbox: the workload and its egress sidecar. Nothing else is ever named. */
const containersOf = (sandboxId: string): [string, string] => {
  if (!SANDBOX_ID.test(sandboxId)) throw new Error('Not a sandbox id.');
  return [`sandbox-${sandboxId}`, `sandbox-egress-${sandboxId}`];
};

/** Which of a sandbox's two containers the Docker daemon still has, in any state. Asked of Docker, not of the sandbox server. */
export async function sandboxContainers(sandboxId: string): Promise<string[]> {
  const wanted = containersOf(sandboxId);
  const { stdout } = await promisify(execFile)('docker', ['ps', '--all', '--format', '{{.Names}}', '--filter', `name=${sandboxId}`]);
  return stdout.split('\n').map((name) => name.trim()).filter((name) => wanted.includes(name)).sort();
}

/**
 * Removes a sandbox's two containers behind the back of the sandbox server and the API, the way
 * a crash of the container runtime would. Only for a sandbox the calling test created itself.
 */
export async function killSandboxContainers(sandboxId: string): Promise<void> {
  await promisify(execFile)('docker', ['rm', '--force', ...containersOf(sandboxId)]);
}

/**
 * Removes the sandboxes that chats in the test database still name: what a run that was killed
 * could not clean up. Called before the data that names them is reset.
 */
export async function destroyLeftoverSandboxes(database: { query(text: string): Promise<{ rows: Array<Record<string, unknown>> }> }): Promise<void> {
  // A first run has no test database yet, and then nothing was left in it.
  const left = await database.query('select sandbox_id from chats where sandbox_id is not null').catch(() => ({ rows: [] }));
  for (const row of left.rows) await sandboxes.destroy(String(row['sandbox_id'])).catch(() => undefined);
}
