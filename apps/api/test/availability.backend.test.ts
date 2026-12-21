import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Availability } from '../src/turns/availability.js';
import { resetTestData, testConfig, until } from './support/backend.js';

const POLICY = { failureThreshold: 2, cooldownSeconds: 60 };
const KEY = 'anthropic/claude-sonnet-5-5';

/** A second instance on the same Redis is what the API is after a restart. */
describe('breaker state across a restart (real Redis)', () => {
  const config = testConfig();
  const started: Availability[] = [];

  async function start(): Promise<Availability> {
    const availability = new Availability(config);
    started.push(availability);
    await availability.onModuleInit();
    return availability;
  }

  async function restarted(expected: (availability: Availability) => boolean): Promise<Availability> {
    let latest: Availability | undefined;
    await until(async () => {
      latest = await start();
      return expected(latest);
    });
    if (latest === undefined) throw new Error('never started');
    return latest;
  }

  beforeEach(() => resetTestData(config));
  afterEach(() => {
    for (const availability of started.splice(0)) availability.onApplicationShutdown();
  });

  it('keeps an open breaker open for the rest of its cool-down, then lets one attempt through', async () => {
    const first = await start();
    const openedAt = Date.now();
    first.now = () => openedAt;
    first.failure(KEY, POLICY);
    first.failure(KEY, POLICY);
    expect(first.state(KEY, POLICY)).toBe('open');

    const second = await restarted((availability) => availability.state(KEY, POLICY) === 'open');
    second.now = () => openedAt + 30_000;
    expect(second.admit(KEY, POLICY)).toBe(false);
    expect(second.view([KEY], POLICY)[0]).toMatchObject({ state: 'open', failures: 2 });

    second.now = () => openedAt + 61_000;
    expect(second.state(KEY, POLICY)).toBe('half_open');
    expect(second.admit(KEY, POLICY)).toBe(true);
    expect(second.admit(KEY, POLICY)).toBe(false);
  });

  it('forgets a breaker that closed or was reset before the restart', async () => {
    const first = await start();
    first.failure(KEY, POLICY);
    first.failure(KEY, POLICY);
    await restarted((availability) => availability.state(KEY, POLICY) === 'open');

    first.reset(KEY);
    const after = await restarted((availability) => availability.state(KEY, POLICY) === 'closed');
    expect(after.view([KEY], POLICY)[0]).toMatchObject({ state: 'closed', failures: 0 });
  });

  it('counts failures below the threshold across a restart', async () => {
    const first = await start();
    first.failure(KEY, POLICY);
    const second = await restarted((availability) => availability.view([KEY], POLICY)[0]?.failures === 1);
    second.failure(KEY, POLICY);
    expect(second.state(KEY, POLICY)).toBe('open');
  });
});
