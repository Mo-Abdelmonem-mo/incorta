import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadAppConfig } from '../src/config/app-config.js';
import type { OpenSandboxSession } from '../src/sandbox/opensandbox-session.js';
import { HOST_SERVICE_PORTS, sandboxes, sh } from './support/sandbox.js';

/**
 * Uses the mirror service from docker-compose.yml and, through it, the public npm registry.
 * It installs one small published package; nothing is sent to a model provider.
 */
describe('package installation through the read-only mirror', () => {
  const registry = loadAppConfig().sandbox.packageRegistry;
  let sandbox: OpenSandboxSession;

  /** Prints `<label> <status>` or `<label> BLOCKED` for one request made inside the sandbox. */
  const probe = (label: string, url: string, method = 'GET'): string =>
    `fetch('${url}',{method:'${method}',redirect:'manual',signal:AbortSignal.timeout(4000)})` +
    `.then(r=>console.log('${label}',r.status),()=>console.log('${label}','BLOCKED'))`;

  beforeAll(async () => {
    if (registry === undefined) throw new Error('PACKAGE_REGISTRY_URL is not set. Run `pnpm setup:env` and `pnpm infra:up`.');
    sandbox = await sandboxes.create({ allowedHosts: [] });
  });

  afterAll(async () => {
    await sandbox.destroy();
  });

  it('installs a published package with npm and with pnpm', async () => {
    const npm = await sh(sandbox, 'mkdir -p /workspace/a && cd /workspace/a && npm init -y >/dev/null && npm install is-number@7.0.0 2>&1 | tail -2 && node -e "console.log(require(\'is-number\')(5))"');
    expect(npm).toMatch(/added 1 package[\s\S]*true$/);
    const pnpm = await sh(sandbox, 'mkdir -p /workspace/b && cd /workspace/b && npm init -y >/dev/null && (pnpm add is-odd@3.0.1 2>&1 | tail -3; node -e "console.log(require(\'is-odd\')(3))")');
    expect(pnpm).toMatch(/true$/);
  });

  it('cannot publish, sign in, audit or reach the registry or any other site directly', async () => {
    // The sandbox's own address at the mirror, as it was given it.
    const url = (await sh(sandbox, 'printenv npm_config_registry')).replace(/\/$/, '');
    expect(url.startsWith(`${registry?.url ?? ''}/c/`)).toBe(true);
    const output = await sh(
      sandbox,
      `node -e "Promise.all([${[
        probe('put', `${url}/some-package`, 'PUT'),
        probe('login', `${url}/-/user/org.couchdb.user:someone`, 'PUT'),
        probe('audit', `${url}/-/npm/v1/security/audits/quick`, 'POST'),
        probe('search', `${url}/-/v1/search?text=x`),
        probe('no-token', `${registry?.url ?? ''}/is-number`),
        probe('forged', `${url.replace(/\.[A-Za-z0-9_-]{43}$/, `.${'A'.repeat(43)}`)}/is-number`),
        probe('direct', 'https://registry.npmjs.org/is-number'),
        probe('site', 'https://example.com/'),
        probe('metadata', 'http://169.254.169.254/'),
      ].join(',')}])"`,
    );
    expect(output.split('\n').sort()).toEqual(['audit 405', 'direct BLOCKED', 'forged 403', 'login 405', 'metadata BLOCKED', 'no-token 403', 'put 405', 'search 404', 'site BLOCKED']);
    const publish = await sh(sandbox, 'cd /workspace/a && npm publish 2>&1 | grep -c -i "E405\\|405\\|ENEEDAUTH" || true');
    expect(Number(publish)).toBeGreaterThan(0);
  });

  it('opens only the mirror port at that address: the other services on the host stay closed', async () => {
    const address = registry?.address ?? '';
    // Ports 80 and 443 are left out: the sidecar's own proxy accepts those connections inside
    // the sandbox's network namespace, so a TCP probe says nothing about the host.
    const ports = [...HOST_SERVICE_PORTS, 22, 3001, registry?.port ?? 0];
    const output = await sh(
      sandbox,
      `node -e "const net=require('net');Promise.all([${ports.join(',')}].map(p=>new Promise(done=>{const s=net.connect({host:'${address}',port:p});` +
        `s.setTimeout(3000);s.on('connect',()=>{done(p+' OPEN');s.destroy()});s.on('timeout',()=>{done(p+' CLOSED');s.destroy()});s.on('error',()=>done(p+' CLOSED'))}))).then(r=>console.log(r.join(',')))"`,
    );
    expect(output).toBe([...ports.slice(0, -1).map((port) => `${port} CLOSED`), `${registry?.port ?? 0} OPEN`].join(','));

    // Port 80, checked with a real listener on the host and a real request.
    const web = createServer((_, response) => response.end('host web server'));
    await new Promise<void>((resolve) => web.listen(80, '0.0.0.0', resolve));
    try {
      expect((await fetch('http://127.0.0.1:80/')).status).toBe(200);
      const reached = await sh(sandbox, `node -e "${probe('web', `http://${address}:80/`)}"`);
      expect(reached).not.toBe('web 200');
    } finally {
      await new Promise((resolve) => web.close(resolve));
    }
  });

  it('does not fetch a dependency named by URL or from a git host', async () => {
    const output = await sh(
      sandbox,
      'cd /workspace/a && (npm install https://example.com/x.tgz 2>&1 | tail -1; npm install github:jonschlinkert/is-even 2>&1 | tail -1; ls node_modules | tr "\\n" " ")',
    );
    expect(output).toMatch(/is-number\s*$/);
  });
});
