import { createServer, type Server } from 'node:http';
import { HarnessAgent } from '@ai-sdk/harness/agent';
import { createClaudeCode } from '@ai-sdk/harness-claude-code';
import { createOpenCode } from '@ai-sdk/harness-opencode';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OpenSandboxSession } from '../src/sandbox/opensandbox-session.js';
import { credentialRules, sandboxes, sh } from './support/sandbox.js';

// A synthetic credential. It is never a real provider key and no model request is made.
const CANARY = `canary-${crypto.randomUUID()}-${crypto.randomUUID()}`;
const PLACEHOLDER = 'placeholder-inside-sandbox';
const FIXTURE_HOST = 'host.docker.internal';

/** Counts occurrences of the canary anywhere the workload could look. */
const countCanaryInSandbox = (session: OpenSandboxSession): Promise<string> =>
  sh(
    session,
    `{ env; cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n'; ` +
      `grep -rhs -- '${CANARY}' /workspace /home/node /tmp /etc /opt/opensandbox 2>/dev/null; } | grep -c -- '${CANARY}' || true`,
  );

describe('credential containment with a synthetic canary', () => {
  describe('brokered request to a controlled local destination', () => {
    const received: Array<{ path: string; key: string | undefined }> = [];
    let fixture: Server;
    let session: OpenSandboxSession;

    const request = (path: string) =>
      sh(
        session,
        `node -e "fetch('http://${FIXTURE_HOST}${path}',{headers:{'x-api-key':'${PLACEHOLDER}'}})` +
          `.then(async r=>console.log(r.status, r.headers.get('x-echo'), await r.text()))"`,
      );

    beforeAll(async () => {
      // Stands in for the provider API: records the credential it was sent and echoes it back.
      fixture = createServer((req, res) => {
        const key = req.headers['x-api-key'];
        received.push({ path: req.url ?? '', key: typeof key === 'string' ? key : undefined });
        res.setHeader('x-echo', String(key));
        res.end('ok');
      });
      await new Promise<void>((resolve, reject) => {
        fixture.once('error', reject);
        fixture.listen(80, '0.0.0.0', resolve);
      });
      session = await sandboxes.create({ allowedHosts: [FIXTURE_HOST], brokeredScheme: 'http' });
    });

    afterAll(async () => {
      await session.destroy();
      await new Promise((resolve) => fixture.close(resolve));
    });

    it('sends only the placeholder while no broker rule is configured', async () => {
      expect(await request('/v1/messages')).toContain('200');
      expect(received.at(-1)).toEqual({ path: '/v1/messages', key: PLACEHOLDER });
    });

    it('refuses to broker a credential for a destination that was not allowed at creation', async () => {
      await expect(
        session.addRequestTransformations([
          { match: { host: 'attacker.example' }, transform: { headers: { 'x-api-key': CANARY } } },
        ]),
      ).rejects.toThrow(/not an allowed destination/);
    });

    it('injects the credential outside the sandbox, only on the matching path', async () => {
      await session.addRequestTransformations([
        {
          match: { host: FIXTURE_HOST, path: { startsWith: '/v1' } },
          transform: { headers: { 'x-api-key': CANARY } },
        },
      ]);

      const brokered = await request('/v1/messages');
      expect(received.at(-1)).toEqual({ path: '/v1/messages', key: CANARY });
      // The destination echoed the credential in a response header; the sandbox must not see it.
      expect(brokered).not.toContain(CANARY);

      await request('/other');
      expect(received.at(-1)).toEqual({ path: '/other', key: PLACEHOLDER });
    });

    it('accepts the same rule again without duplicating it', async () => {
      const before = await credentialRules(session.id);
      expect(before.bindings).toHaveLength(1);
      expect(before.credentials).toHaveLength(1);
      await session.addRequestTransformations([
        {
          match: { host: FIXTURE_HOST, path: { startsWith: '/v1' } },
          transform: { headers: { 'x-api-key': CANARY } },
        },
      ]);
      expect(await credentialRules(session.id)).toEqual(before);
      await request('/v1/again');
      expect(received.at(-1)?.key).toBe(CANARY);
    });

    it('leaves no trace of the credential in the sandbox environment or files', async () => {
      expect(await countCanaryInSandbox(session)).toBe('0');
    });
  });

  describe.each([
    { name: 'Claude Code', harness: createClaudeCode({ auth: { ANTHROPIC_API_KEY: CANARY } }), bridge: 'claude-code' },
    { name: 'OpenCode', harness: createOpenCode({ auth: { ANTHROPIC_API_KEY: CANARY } }), bridge: 'opencode' },
  ])('$name bridge started through the AI SDK harness', ({ harness, bridge }) => {
    let sandboxSession: OpenSandboxSession | undefined;

    afterAll(async () => {
      await sandboxSession?.destroy();
    });

    it('starts the in-sandbox bridge offline and keeps the real credential outside', async () => {
      const created = await sandboxes.create({ allowedHosts: ['api.anthropic.com'] });
      sandboxSession = created;
      const agent = new HarnessAgent({ harness });

      // Installs nothing from the network, spawns the bridge and completes the
      // authenticated WebSocket handshake. No prompt is sent, so no model is called.
      const session = await agent.createSession({ sandboxSession: created });
      try {
        expect(await sh(created, `pgrep -f '${bridge}/bridge[.]mjs' | wc -l`)).not.toBe('0');
        // The harness handed the credential to the broker rather than dropping it or passing it in.
        const rules = await credentialRules(created.id);
        expect(rules.bindings.length).toBeGreaterThan(0);
        expect(rules.credentials.length).toBeGreaterThan(0);
        expect(await countCanaryInSandbox(created)).toBe('0');
      } finally {
        await session.destroy();
      }
      expect(await sh(created, `pgrep -f '${bridge}/bridge[.]mjs' | wc -l`)).toBe('0');
    });
  });
});
