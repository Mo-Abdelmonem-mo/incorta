import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AGENTS, benchApplication, containersOf, dockerStats, MEASURED, POOL_SIZE, report, type Sample, SAMPLES, summarize, writeRecord } from './support/bench.js';
import { ScriptedProvider } from './support/scripted-provider.js';

/**
 * Where a turn's time goes, measured against real sandboxes, the real harness and the real
 * agent CLIs. THE MODEL PROVIDER IS A LOCAL SCRIPT that answers at once, so "first output"
 * here is everything except the model: it is a floor for the product's own overhead and never
 * a time to a real model's first token.
 *
 *   pnpm --filter @incorta/api bench            (BENCH_SAMPLES=5 by default)
 *
 * Each benchmark file writes a record of its own; `BENCH_RECORD` collects them in one file
 * (see `writeRecord`).
 */
describe('latency with a scripted provider', () => {
  const provider = new ScriptedProvider();
  const results: Record<string, unknown> = {};
  const bench = benchApplication(provider);

  beforeAll(async () => {
    await provider.start();
  });

  // After each scenario, so that a run cut short keeps what it had measured.
  afterEach(() => {
    writeRecord(results);
  });

  afterAll(async () => {
    await provider.stop();
  });

  it('without the pool: a new sandbox for every first turn', async () => {
    await bench.start(0);
    try {
      for (const agent of MEASURED) {
        const first: Sample[] = [];
        const later: Sample[] = [];
        for (let index = 0; index < SAMPLES; index += 1) {
          const { user, id } = await bench.newChat(agent);
          const sample = await bench.turn(user, id);
          expect(sample).toMatchObject({ created: true, pooled: false });
          first.push(sample);
          later.push(await bench.turn(user, id));
          await user.request('DELETE', `/chats/${id}`);
        }
        results[`${agent.name}: first turn, sandbox created during the turn`] = report(first);
        results[`${agent.name}: later turn, existing sandbox and agent session`] = report(later);
      }
    } finally {
      await bench.stop();
    }
  });

  it('with the pool: first turns take a sandbox made ahead of time', async () => {
    await bench.start(POOL_SIZE);
    try {
      const fillStarted = performance.now();
      await bench.filled();
      results['pool: time to fill from empty (two sandboxes, one after the other)'] = { ms: Math.round(performance.now() - fillStarted) };

      // What two idle sandboxes cost while they wait.
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      results['pool: idle cost per container'] = await dockerStats((await bench.waiting()).flatMap(containersOf));

      for (const agent of MEASURED) {
        const first: Sample[] = [];
        const refill: number[] = [];
        for (let index = 0; index < SAMPLES; index += 1) {
          await bench.filled();
          const { user, id } = await bench.newChat(agent);
          const taken = performance.now();
          const sample = await bench.turn(user, id);
          expect(sample).toMatchObject({ created: true, pooled: true });
          first.push(sample);
          await bench.filled();
          refill.push(Math.round(performance.now() - taken));
          await user.request('DELETE', `/chats/${id}`);
        }
        results[`${agent.name}: first turn, sandbox from the pool`] = report(first);
        results[`${agent.name}: time until the pool is full again after one is taken`] = summarize(refill);
      }

      // Two chats starting at the same moment, each with a pooled sandbox.
      const together: Sample[] = [];
      for (let round = 0; round < Math.max(2, Math.ceil(SAMPLES / 2)); round += 1) {
        await bench.filled();
        const pair = await Promise.all([bench.newChat(AGENTS[0]), bench.newChat(AGENTS[0])]);
        const samples = await Promise.all(pair.map(({ user, id }) => bench.turn(user, id, { alone: false })));
        expect(samples.map((sample) => sample.pooled)).toEqual([true, true]);
        together.push(...samples);
        for (const { user, id } of pair) await user.request('DELETE', `/chats/${id}`);
      }
      results['Claude Code: two first turns at once, both from the pool'] = report(together);
    } finally {
      await bench.stop();
    }
  });
});
