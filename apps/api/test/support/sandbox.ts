import { fileURLToPath } from 'node:url';
import { loadAppConfig } from '../../src/config/app-config.js';
import type { OpenSandboxSession } from '../../src/sandbox/opensandbox-session.js';
import { OpenSandboxService } from '../../src/sandbox/opensandbox.service.js';

process.loadEnvFile(fileURLToPath(new URL('../../../../.env', import.meta.url)));

export const sandboxes = new OpenSandboxService(loadAppConfig());

/** Runs a shell command as the sandbox user and returns trimmed stdout. */
export async function sh(session: OpenSandboxSession, command: string): Promise<string> {
  const result = await session.run({ command });
  return result.stdout.trim();
}

/** A Node one-liner that reports whether each URL is reachable from inside a sandbox. */
export function probeCommand(urls: ReadonlyArray<string>): string {
  const script =
    `Promise.all(${JSON.stringify(urls)}.map(u=>fetch(u,{signal:AbortSignal.timeout(6000)})` +
    `.then(r=>u+' REACHED '+r.status).catch(e=>u+' BLOCKED')))` +
    `.then(l=>console.log(l.join('\\n')))`;
  return `node -e ${JSON.stringify(script)}`;
}
