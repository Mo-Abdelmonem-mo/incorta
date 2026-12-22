import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AGENTS, benchApplication, POOL_SIZE, type Sample, writeRecord } from './support/bench.js';
import { ScriptedProvider } from './support/scripted-provider.js';

/**
 * What the harness asks of the sandbox while it starts an agent, call by call, with times, and
 * when the agent's requests reach the model provider. It answers one question: where do the
 * seconds between "sandbox ready" and "first output" go, and how much of them comes before the
 * model is asked anything? Scripted provider; nothing here is a measurement of a model.
 *
 * One run of each, so these are a picture of the order of things and not a distribution: the
 * figures to quote are the medians of `latency.bench.ts`.
 */
interface Line {
  atMs: number;
  tookMs?: number;
  what: string;
}

/** A session token or a hash in a command line says nothing here and does not belong in a record. */
const shown = (text: string): string => text.replace(/[A-Za-z0-9+/_=-]{24,}/g, '<...>');

/** Everything known about one turn on one clock: milliseconds after its request was sent. */
function timeline(sample: Sample): Line[] {
  return [
    ...sample.calls.map((call) => ({ atMs: Math.round(call.startMs), tookMs: Math.round(call.tookMs), what: `${call.call} ${shown(call.detail)}`.trim() })),
    ...(sample.providerRequests ?? []).map(({ atMs, path, model, messages, maxTokens, tools }) => ({
      atMs,
      what: `PROVIDER received ${path}: model ${model ?? '-'}, ${messages} message(s), ${tools} tool(s), at most ${maxTokens ?? '-'} tokens out`,
    })),
    // The server counts from the start of the turn's work, which is when the response headers are sent, give or take a few milliseconds.
    ...Object.entries(sample.phases).map(([phase, atMs]) => ({ atMs: sample.headersMs + atMs, what: `MARK ${phase}` })),
    { atMs: sample.firstTextMs, what: 'FIRST TEXT reaches the client' },
    { atMs: sample.totalMs, what: 'END of the response' },
  ].sort((a, b) => a.atMs - b.atMs);
}

describe('what starting an agent costs, call by call', () => {
  const provider = new ScriptedProvider();
  const results: Record<string, unknown> = {};
  const bench = benchApplication(provider);

  beforeAll(async () => {
    await provider.start();
  });

  afterEach(() => {
    writeRecord(results);
  });

  afterAll(async () => {
    await provider.stop();
  });

  it.each([
    ['sandbox created during the turn', 0],
    ['sandbox from the pool', POOL_SIZE],
  ] as const)('first and second turn of each agent, %s', async (how, pool) => {
    await bench.start(pool);
    try {
      for (const agent of AGENTS) {
        if (pool > 0) await bench.filled();
        const { user, id } = await bench.newChat(agent);
        for (const label of ['first turn', 'second turn']) {
          const sample = await bench.turn(user, id);
          if (label === 'first turn') expect(sample).toMatchObject({ created: true, pooled: pool > 0 });
          const lines = timeline(sample);
          results[`call by call (one run): ${agent.name}, ${label}, ${how}`] = lines;
          console.log(
            `\n${agent.name}, ${label}, ${how}: first text after ${sample.firstTextMs} ms\n${lines
              .map((line) => `${String(line.atMs).padStart(6)} ms  ${line.tookMs === undefined ? '         ' : `+${String(line.tookMs).padStart(5)} ms`}  ${line.what}`)
              .join('\n')}`,
          );
        }
        await user.request('DELETE', `/chats/${id}`);
      }
    } finally {
      await bench.stop();
    }
  });
});
