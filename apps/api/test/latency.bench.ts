import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SandboxPool } from '../src/sandbox/sandbox-pool.js';
import { HarnessAgentRunner } from '../src/turns/harness-agent-runner.js';
import { resetTestData, startApi, type TestApi, testConfig, TestUser, until } from './support/backend.js';
import { sandboxes } from './support/sandbox.js';
import { REPLY, ScriptedProvider, STAND_INS } from './support/scripted-provider.js';

/**
 * Where a turn's time goes, measured against real sandboxes, the real harness and the real
 * agent CLIs. THE MODEL PROVIDER IS A LOCAL SCRIPT that answers at once, so "first output"
 * here is everything except the model: it is a floor for the product's own overhead and never
 * a time to a real model's first token.
 *
 *   pnpm --filter @incorta/api bench            (BENCH_SAMPLES=5 by default)
 */
const SAMPLES = Number(process.env['BENCH_SAMPLES'] ?? '5');
const POOL_SIZE = 2;
const CANARY = `canary-bench-${crypto.randomUUID()}`;
const AGENTS = [
  { name: 'Claude Code', agentId: 'claude-code', modelId: 'claude-sonnet-5-5' },
  { name: 'OpenCode', agentId: 'opencode', modelId: 'claude-sonnet-5-5' },
] as const;

interface Sample {
  /** Client clock: request sent to response headers received. */
  headersMs: number;
  /** Client clock: request sent to the first text of the answer. */
  firstTextMs: number;
  totalMs: number;
  /** Server clock, monotonic, from the start of the turn's work. */
  phases: Record<string, number>;
  sandboxReadyMs: number;
  pooled: boolean | null;
  created: boolean;
}
interface Summary {
  n: number;
  min: number;
  p50: number;
  p95: number;
  max: number;
}

function summarize(values: number[]): Summary | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  // Nearest rank: with few samples the 95th percentile is simply the largest.
  const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? 0;
  return { n: sorted.length, min: sorted[0] ?? 0, p50: at(0.5), p95: at(0.95), max: sorted.at(-1) ?? 0 };
}

/** Time spent between consecutive marks, which is what one step cost. */
function steps(samples: Sample[]): Record<string, Summary | null> {
  // `first_event` is left out: the turn's opening frame is sent before any of this starts.
  const order = ['sandbox_ready', 'agent_session', 'prompt_ready', 'stream_open', 'first_output'];
  const out: Record<string, Summary | null> = {};
  let previous: string | undefined;
  for (const phase of order) {
    const from = previous;
    out[from === undefined ? `start -> ${phase}` : `${from} -> ${phase}`] = summarize(
      samples.flatMap((sample) => {
        const end = sample.phases[phase];
        const start = from === undefined ? 0 : sample.phases[from];
        return end === undefined || start === undefined ? [] : [end - start];
      }),
    );
    previous = phase;
  }
  return out;
}

function report(samples: Sample[]) {
  return {
    requestToHeadersMs: summarize(samples.map((sample) => sample.headersMs)),
    requestToFirstTextMs: summarize(samples.map((sample) => sample.firstTextMs)),
    requestToEndMs: summarize(samples.map((sample) => sample.totalMs)),
    sandboxReadyMs: summarize(samples.map((sample) => sample.sandboxReadyMs)),
    serverStepsMs: steps(samples),
  };
}

async function dockerStats(names: string[]): Promise<Array<{ name: string; cpuPercent: number; memoryMiB: number }>> {
  if (names.length === 0) return [];
  const { stdout } = await promisify(execFile)('docker', ['stats', '--no-stream', '--format', '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}', ...names]);
  return stdout
    .trim()
    .split('\n')
    .map((line) => {
      const [name = '', cpu = '0', memory = '0MiB'] = line.split('|');
      const used = memory.split('/')[0]?.trim() ?? '0MiB';
      const amount = Number.parseFloat(used);
      const memoryMiB = used.endsWith('GiB') ? amount * 1024 : used.endsWith('KiB') ? amount / 1024 : amount;
      return { name, cpuPercent: Number.parseFloat(cpu), memoryMiB: Math.round(memoryMiB * 10) / 10 };
    });
}

describe('latency with a scripted provider', () => {
  const provider = new ScriptedProvider();
  const results: Record<string, unknown> = {};
  let api: TestApi;
  const chats: Array<{ user: TestUser; id: string }> = [];

  const start = async (pool: number): Promise<void> => {
    const config = testConfig({ ANTHROPIC_API_KEY: CANARY, WARM_SANDBOXES: String(pool), MAX_ACTIVE_TURNS: '4' });
    await resetTestData(config);
    const runner = new HarnessAgentRunner(sandboxes, config, STAND_INS, { take: (access) => api.app.get(SandboxPool).take(access) });
    api = await startApi(config, runner, 0, STAND_INS);
  };
  const stop = async (): Promise<void> => {
    for (const { user, id } of chats.splice(0)) await user.request('DELETE', `/chats/${id}`);
    await api.app.get(SandboxPool).drain();
    await api.close();
  };
  const waiting = async (): Promise<string[]> =>
    (await api.database.query<{ id: string }>('select sandbox_id as id from warm_sandboxes')).rows.map((row) => row.id);
  const filled = (): Promise<void> => until(async () => (await waiting()).length === POOL_SIZE, 300_000);

  /** One turn, timed from the client side and from the server's own record of it. */
  const turn = async (user: TestUser, chatId: string): Promise<Sample> => {
    const sent = performance.now();
    const response = await user.send(chatId, 'Say hello.');
    const headersMs = performance.now() - sent;
    expect(response.status).toBe(200);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let text = '';
    let firstTextMs: number | undefined;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (firstTextMs === undefined && text.includes('"type":"text-delta"')) firstTextMs = performance.now() - sent;
    }
    const totalMs = performance.now() - sent;
    expect(text).toContain(REPLY.split(' ')[0]);
    const row = (
      await api.database.query<{ phase_ms: Record<string, number>; sandbox_ready_ms: number; sandbox_pooled: boolean | null; sandbox_created: boolean }>(
        'select phase_ms, sandbox_ready_ms, sandbox_pooled, sandbox_created from turns where chat_id = $1 order by started_at desc limit 1',
        [chatId],
      )
    ).rows[0];
    if (row === undefined || firstTextMs === undefined) throw new Error('The turn left no record or produced no text.');
    return {
      headersMs: Math.round(headersMs),
      firstTextMs: Math.round(firstTextMs),
      totalMs: Math.round(totalMs),
      phases: row.phase_ms,
      sandboxReadyMs: row.sandbox_ready_ms,
      pooled: row.sandbox_pooled,
      created: row.sandbox_created,
    };
  };
  const newChat = async (agent: (typeof AGENTS)[number]): Promise<{ user: TestUser; id: string }> => {
    const user = await TestUser.signIn(api.url);
    const { id } = await user.createChat(agent.agentId, agent.modelId);
    chats.push({ user, id });
    return { user, id };
  };

  beforeAll(async () => {
    await provider.start();
  });

  afterAll(async () => {
    await provider.stop();
    const directory = resolve(import.meta.dirname, '../../../docs/evidence');
    mkdirSync(directory, { recursive: true });
    const file = resolve(directory, `benchmark-scripted-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    writeFileSync(
      file,
      `${JSON.stringify(
        {
          kind: 'SCRIPTED PROVIDER - not a measurement of any real model',
          note: 'Real sandboxes, real harness, real agent CLIs. The provider is a local script that answers immediately.',
          recordedAt: new Date().toISOString(),
          samplesPerScenario: SAMPLES,
          poolSize: POOL_SIZE,
          percentiles: 'nearest rank',
          results,
        },
        null,
        2,
      )}\n`,
    );
    console.log(`Benchmark written to ${file}`);
  });

  it('without the pool: a new sandbox for every first turn', async () => {
    await start(0);
    try {
      for (const agent of AGENTS) {
        const first: Sample[] = [];
        const later: Sample[] = [];
        for (let index = 0; index < SAMPLES; index += 1) {
          const { user, id } = await newChat(agent);
          const sample = await turn(user, id);
          expect(sample).toMatchObject({ created: true, pooled: false });
          first.push(sample);
          later.push(await turn(user, id));
          await user.request('DELETE', `/chats/${id}`);
        }
        results[`${agent.name}: first turn, sandbox created during the turn`] = report(first);
        results[`${agent.name}: later turn, existing sandbox and agent session`] = report(later);
      }
    } finally {
      await stop();
    }
  });

  it('with the pool: first turns take a sandbox made ahead of time', async () => {
    await start(POOL_SIZE);
    try {
      const fillStarted = performance.now();
      await filled();
      results['pool: time to fill from empty (two sandboxes, one after the other)'] = { ms: Math.round(performance.now() - fillStarted) };

      // What two idle sandboxes cost while they wait.
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      const idle = await waiting();
      results['pool: idle cost per container'] = await dockerStats(idle.flatMap((id) => [`sandbox-${id}`, `sandbox-egress-${id}`]));

      for (const agent of AGENTS) {
        const first: Sample[] = [];
        const refill: number[] = [];
        for (let index = 0; index < SAMPLES; index += 1) {
          await filled();
          const { user, id } = await newChat(agent);
          const taken = performance.now();
          const sample = await turn(user, id);
          expect(sample).toMatchObject({ created: true, pooled: true });
          first.push(sample);
          await filled();
          refill.push(Math.round(performance.now() - taken));
          await user.request('DELETE', `/chats/${id}`);
        }
        results[`${agent.name}: first turn, sandbox from the pool`] = report(first);
        results[`${agent.name}: time until the pool is full again after one is taken`] = summarize(refill);
      }

      // Two chats starting at the same moment, each with a pooled sandbox.
      const together: Sample[] = [];
      for (let round = 0; round < Math.max(2, Math.ceil(SAMPLES / 2)); round += 1) {
        await filled();
        const pair = await Promise.all([newChat(AGENTS[0]), newChat(AGENTS[0])]);
        const samples = await Promise.all(pair.map(({ user, id }) => turn(user, id)));
        expect(samples.map((sample) => sample.pooled)).toEqual([true, true]);
        together.push(...samples);
        for (const { user, id } of pair) await user.request('DELETE', `/chats/${id}`);
      }
      results['Claude Code: two first turns at once, both from the pool'] = report(together);
    } finally {
      await stop();
    }
  });
});
