import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { TestUser } from './support/backend.js';
import { until } from './support/backend.js';
import { AGENTS, benchApplication, type ContainerStats, containersOf, dockerStats, POOL_SIZE, report, type Sample, SAMPLES, summarize, writeRecord } from './support/bench.js';
import { run, ScriptedProvider, SLOW } from './support/scripted-provider.js';

/**
 * What sandboxes and turns cost this machine: memory and CPU of a chat's sandbox and of its
 * egress sidecar, the memory of the process that runs the API, and how four chats that start at
 * the same moment fare with a pool of two. THE MODEL PROVIDER IS A LOCAL SCRIPT, and the agents
 * do no real work in these turns: a build or a dev server in the workspace comes on top.
 */
const STATS_SAMPLES = 3;
const MiB = 1024 * 1024;

/** Lowest, middle and highest of a few readings, with the decimals the readings have. */
function spread(values: number[]): { n: number; min: number; median: number; max: number } {
  const sorted = [...values].sort((a, b) => a - b);
  return { n: sorted.length, min: sorted[0] ?? 0, median: sorted[Math.floor((sorted.length - 1) / 2)] ?? 0, max: sorted.at(-1) ?? 0 };
}

function perContainer(readings: ContainerStats[][]) {
  const of = (sidecar: boolean): ContainerStats[] => readings.flat().filter((reading) => reading.name.startsWith('sandbox-egress-') === sidecar);
  const summary = (stats: ContainerStats[]) => ({ memoryMiB: spread(stats.map((one) => one.memoryMiB)), cpuPercent: spread(stats.map((one) => one.cpuPercent)) });
  return { sandbox: summary(of(false)), sidecar: summary(of(true)) };
}

describe('resources with a scripted provider', () => {
  const provider = new ScriptedProvider();
  const results: Record<string, unknown> = {};
  const bench = benchApplication(provider);

  const readings = async (sandboxId: string): Promise<ContainerStats[][]> => {
    const taken: ContainerStats[][] = [];
    for (let index = 0; index < STATS_SAMPLES; index += 1) taken.push(await dockerStats(containersOf(sandboxId)));
    return taken;
  };

  /** The sandbox container's own account of itself, which also holds the most memory it ever used. */
  const cgroup = async (chatId: string) => {
    const [current = 0, peak = 0, cpuMicros = 0] = (
      await bench.inSandbox(chatId, `cat /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory.peak; awk '/^usage_usec/ {print $2}' /sys/fs/cgroup/cpu.stat`)
    )
      .split('\n')
      .map(Number);
    return { memoryNowMiB: Math.round(current / MiB), memoryPeakMiB: Math.round(peak / MiB), cpuSecondsSinceItStarted: Math.round(cpuMicros / 10_000) / 100 };
  };

  /**
   * Readings taken while a turn is under way: after `underWay` appeared in its stream, and with
   * the turn still running when the last reading was done. The turn is then stopped.
   */
  const during = async (user: TestUser, chatId: string, sandboxId: string, text: string, underWay: string): Promise<ContainerStats[][]> => {
    const response = await user.send(chatId, text);
    expect(response.status).toBe(200);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let seen = '';
    const drained = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        seen += decoder.decode(value, { stream: true });
      }
    })();
    await until(() => seen.includes(underWay), 60_000);
    const taken = await readings(sandboxId);
    const last = (await user.json<Array<{ id: string; status: string }>>('GET', `/chats/${chatId}/turns`)).at(-1);
    expect(last?.status).toBe('running');
    await user.request('POST', `/chats/${chatId}/turns/${last?.id ?? ''}/stop`);
    await drained;
    return taken;
  };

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

  it('a chat sandbox and its sidecar: idle after a turn, and during a turn', async () => {
    await bench.start(0);
    try {
      for (const agent of AGENTS) {
        const { user, id } = await bench.newChat(agent);
        await bench.turn(user, id);
        const sandboxId = await bench.sandboxOf(id);
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        results[`${agent.name}: sandbox and sidecar, idle after the first turn`] = { ...perContainer(await readings(sandboxId)), sandboxByItsOwnAccount: await cgroup(id) };
        // The OpenAI stand-in's whole answer is a handful of events, too short to take readings in.
        if (agent.agentId !== 'codex') {
          results[`${agent.name}: sandbox and sidecar, while a reply streams (a word every 0.4 s)`] = perContainer(
            await during(user, id, sandboxId, `${SLOW} Say hello slowly.`, '"type":"text-delta"'),
          );
        }
        // Last: the scripted provider answers every later message of a chat that once carried this marker as it answers the marker.
        // Not a plain `sleep`: the turn was over before the readings were, as if the agent had not waited for it.
        results[`${agent.name}: sandbox and sidecar, while the agent runs a shell command (waiting)`] = perContainer(
          await during(user, id, sandboxId, `Do this. ${run('timeout 30 tail -f /dev/null')}`, '"type":"tool-input-available"'),
        );
        results[`${agent.name}: sandbox by its own account, after these turns`] = await cgroup(id);
        await user.request('DELETE', `/chats/${id}`);
      }
    } finally {
      await bench.stop();
    }
  });

  it('four first turns at the same moment with a pool of two, and the memory of the process that runs the API', async () => {
    await bench.start(POOL_SIZE);
    try {
      await bench.filled();
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      const rest = process.memoryUsage();
      let peakRss = rest.rss;
      const watch = setInterval(() => {
        peakRss = Math.max(peakRss, process.memoryUsage().rss);
      }, 100);
      const pooled: Sample[] = [];
      const created: Sample[] = [];
      const allFour: number[] = [];
      try {
        for (let round = 0; round < SAMPLES; round += 1) {
          await bench.filled();
          const four = await Promise.all(Array.from({ length: 4 }, () => bench.newChat(AGENTS[0])));
          const samples = await Promise.all(four.map(({ user, id }) => bench.turn(user, id, { alone: false })));
          // Two find a sandbox waiting; the other two have one made, while the pool is being refilled as well.
          expect(samples.map((sample) => sample.pooled).sort()).toEqual([false, false, true, true]);
          pooled.push(...samples.filter((sample) => sample.pooled === true));
          created.push(...samples.filter((sample) => sample.pooled !== true));
          allFour.push(Math.max(...samples.map((sample) => sample.firstTextMs)));
          for (const { user, id } of four) await user.request('DELETE', `/chats/${id}`);
        }
      } finally {
        clearInterval(watch);
      }
      results['Claude Code: four first turns at once, the two that took a pooled sandbox'] = report(pooled);
      results['Claude Code: four first turns at once, the two whose sandbox was created'] = report(created);
      results['Claude Code: four first turns at once, until all four had their first text'] = summarize(allFour);
      results['memory of the benchmark process (API, scripted provider and test runner in one Node process)'] = {
        note: 'Not the memory of a deployed API: the test runner and the scripted provider are in the same process. The difference between the two figures is what four turns at once added.',
        atRestRssMiB: Math.round(rest.rss / MiB),
        atRestHeapUsedMiB: Math.round(rest.heapUsed / MiB),
        peakRssWithFourTurnsAtOnceMiB: Math.round(peakRss / MiB),
        afterwardsRssMiB: Math.round(process.memoryUsage().rss / MiB),
      };
    } finally {
      await bench.stop();
    }
  });
});
