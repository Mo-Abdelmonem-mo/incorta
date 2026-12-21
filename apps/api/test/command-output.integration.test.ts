import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OpenSandboxSession } from '../src/sandbox/opensandbox-session.js';
import { sandboxes } from './support/sandbox.js';

/**
 * The sandbox image shortens the wait the command daemon adds after every command. This
 * checks what that could put at risk: that a command's whole output and its exit code still
 * arrive, for output of every size, many times over.
 */
describe('command output with the shortened wait', () => {
  let session: OpenSandboxSession;

  beforeAll(async () => {
    session = await sandboxes.create({ allowedHosts: [] });
  });

  afterAll(async () => {
    await session.destroy();
  });

  it('delivers all output and the exit code, every time', async () => {
    const sizes = [0, 1, 100, 4096, 65_536, 1_000_000];
    const times: number[] = [];
    for (let round = 0; round < 40; round += 1) {
      for (const size of sizes) {
        const began = performance.now();
        const result = await session.run({ command: `head -c ${size} /dev/zero | tr '\\0' 'x'; echo END; echo ERR >&2; exit ${round % 3}` });
        times.push(performance.now() - began);
        expect(result.stdout.length).toBe(size + 4);
        expect(result.stdout.endsWith('END\n')).toBe(true);
        expect(result.stderr).toBe('ERR\n');
        expect(result.exitCode).toBe(round % 3);
      }
    }
    // The point of the setting: a command that does nothing no longer costs a fifth of a second.
    const sorted = [...times].sort((a, b) => a - b);
    expect(sorted[Math.floor(sorted.length / 2)]).toBeLessThan(150);
  });

  it('delivers output that is written just before the command ends, from 20 commands at once', async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) => session.run({ command: `sleep 0.${index % 5}; seq 1 2000; echo LAST-${index}` })),
    );
    results.forEach((result, index) => {
      expect(result.exitCode).toBe(0);
      expect(result.stdout.split('\n').length).toBe(2002);
      expect(result.stdout.endsWith(`LAST-${index}\n`)).toBe(true);
    });
  });
});
