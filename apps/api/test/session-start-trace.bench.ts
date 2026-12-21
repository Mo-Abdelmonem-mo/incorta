import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OpenSandboxSession } from '../src/sandbox/opensandbox-session.js';
import type { OpenSandboxService } from '../src/sandbox/opensandbox.service.js';
import { HarnessAgentRunner } from '../src/turns/harness-agent-runner.js';
import { readStream, resetTestData, startApi, type TestApi, testConfig, TestUser, textOf } from './support/backend.js';
import { NO_POOL, sandboxes } from './support/sandbox.js';
import { REPLY, ScriptedProvider, STAND_INS } from './support/scripted-provider.js';

/**
 * What the harness asks of the sandbox while it starts an agent, call by call, with times.
 * It answers one question: where do the seconds between "sandbox ready" and "first output" go?
 * Scripted provider; nothing here is a measurement of a model.
 */
const TRACED = [
  'readTextFile', 'readBinaryFile', 'writeFile', 'writeTextFile', 'writeBinaryFile', 'stat', 'listDirectory',
  'run', 'spawn', 'getPortEndpoint', 'addRequestTransformations', 'revokeCredentials',
] as const;

interface Call {
  atMs: number;
  tookMs: number;
  call: string;
  detail: string;
}

describe('what starting an agent costs, call by call', () => {
  const config = testConfig({ ANTHROPIC_API_KEY: `canary-trace-${crypto.randomUUID()}` });
  const provider = new ScriptedProvider();
  let api: TestApi;
  let calls: Call[] = [];
  let origin = 0;

  const traced = (session: OpenSandboxSession): OpenSandboxSession => {
    const target = session as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    for (const name of TRACED) {
      const original = target[name];
      if (original === undefined) continue;
      target[name] = async (...args: unknown[]) => {
        const began = performance.now();
        const first = (args[0] ?? {}) as { command?: string; path?: string; port?: number };
        const detail = String(first.command ?? first.path ?? first.port ?? '').replace(/\s+/g, ' ').slice(0, 110);
        try {
          return await original(...args);
        } finally {
          calls.push({ atMs: Math.round(began - origin), tookMs: Math.round(performance.now() - began), call: name, detail });
        }
      };
    }
    return session;
  };
  const tracing = {
    create: async (...args: Parameters<OpenSandboxService['create']>) => {
      const began = performance.now();
      const session = await sandboxes.create(...args);
      calls.push({ atMs: Math.round(began - origin), tookMs: Math.round(performance.now() - began), call: 'SANDBOX create', detail: '' });
      return traced(session);
    },
    resume: async (...args: Parameters<OpenSandboxService['resume']>) => {
      const began = performance.now();
      const session = await sandboxes.resume(...args);
      calls.push({ atMs: Math.round(began - origin), tookMs: Math.round(performance.now() - began), call: 'SANDBOX resume', detail: '' });
      return traced(session);
    },
    attach: (id: string) => sandboxes.attach(id),
    destroy: (id: string) => sandboxes.destroy(id),
    inspect: (id: string) => sandboxes.inspect(id),
  } as unknown as OpenSandboxService;

  beforeAll(async () => {
    await provider.start();
    await resetTestData(config);
    api = await startApi(config, new HarnessAgentRunner(tracing, config, STAND_INS, NO_POOL));
  });

  afterAll(async () => {
    await api.close();
    await provider.stop();
  });

  it.each([
    ['Claude Code', 'claude-code'],
    ['OpenCode', 'opencode'],
  ])('%s', async (name, agentId) => {
    const user = await TestUser.signIn(api.url);
    const { id } = await user.createChat(agentId, 'claude-sonnet-5-5');
    try {
      for (const label of ['first turn', 'second turn']) {
        calls = [];
        origin = performance.now();
        const before = provider.requests.length;
        expect(textOf(await readStream(await user.send(id, 'Say hello.')))).toBe(REPLY);
        const total = Math.round(performance.now() - origin);
        const lines = calls
          .sort((a, b) => a.atMs - b.atMs)
          .map((call) => `${String(call.atMs).padStart(6)} ms  +${String(call.tookMs).padStart(5)} ms  ${call.call.padEnd(26)} ${call.detail}`);
        console.log(
          `\n${name}, ${label}: ${total} ms in all, ${provider.requests.length - before} request(s) to the scripted provider\n${lines.join('\n')}`,
        );
      }
    } finally {
      await user.request('DELETE', `/chats/${id}`);
    }
  });
});
