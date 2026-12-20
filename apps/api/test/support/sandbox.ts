import { fileURLToPath } from 'node:url';
import { ConnectionConfig, Sandbox } from '@alibaba-group/opensandbox';
import { loadAppConfig } from '../../src/config/app-config.js';
import type { OpenSandboxSession } from '../../src/sandbox/opensandbox-session.js';
import { OpenSandboxService } from '../../src/sandbox/opensandbox.service.js';

process.loadEnvFile(fileURLToPath(new URL('../../../../.env', import.meta.url)));

const config = loadAppConfig();

export const sandboxes = new OpenSandboxService(config);

/** Names of the credential rules stored for a sandbox, read through the trusted management API. */
export async function credentialRules(
  sandboxId: string,
): Promise<{ credentials: string[]; bindings: string[] }> {
  const handle = await Sandbox.connect({
    connectionConfig: new ConnectionConfig({
      domain: config.openSandbox.domain,
      apiKey: config.openSandbox.apiKey,
    }),
    sandboxId,
    skipHealthCheck: true,
  });
  try {
    const [credentials, bindings] = await Promise.all([
      handle.credentialVault.listCredentials(),
      handle.credentialVault.listBindings(),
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
