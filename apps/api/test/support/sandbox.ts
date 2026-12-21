import { execFile } from 'node:child_process';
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
    'run', '--rm', '--entrypoint', 'sh', config.sandbox.image, '-c', command,
  ]);
  return stdout.trim();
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
