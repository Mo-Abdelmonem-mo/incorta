import type { ExecdCommands, ServerStreamEvent } from '@alibaba-group/opensandbox';
import { describe, expect, it, vi } from 'vitest';
import { spawnSandboxProcess } from './sandbox-process.js';

/** A stand-in for the OpenSandbox command API that replays a fixed event sequence. */
function commandsEmitting(events: ServerStreamEvent[], gate?: Promise<unknown>) {
  const interrupt = vi.fn(() => Promise.resolve());
  const commands = {
    async *runStream() {
      for (const event of events) {
        yield event;
        if (event.type === 'init') await gate;
      }
    },
    interrupt,
  } as unknown as ExecdCommands;
  return { commands, interrupt };
}

const spawn = (fake: ReturnType<typeof commandsEmitting>, abortSignal?: AbortSignal) =>
  spawnSandboxProcess({ commands: fake.commands, command: 'irrelevant', runOptions: {}, abortSignal });

describe('spawnSandboxProcess', () => {
  it('maps a completed command to exit code 0 and preserves output bytes', async () => {
    const process = await spawn(
      commandsEmitting([
        { type: 'init', text: 'cmd-1' },
        { type: 'stdout', text: 'a\n' },
        { type: 'stderr', text: 'warn\n' },
        { type: 'stdout', text: 'b' },
        { type: 'execution_complete' },
      ]),
    );
    expect(await new Response(process.stdout).text()).toBe('a\nb');
    expect(await new Response(process.stderr).text()).toBe('warn\n');
    expect(await process.wait()).toEqual({ exitCode: 0 });
  });

  it('reads the exit code from a failed command', async () => {
    const process = await spawn(
      commandsEmitting([
        { type: 'init', text: 'cmd-1' },
        { type: 'error', error: { ename: 'CommandExecError', evalue: '3', exit_code: 3 } },
      ]),
    );
    expect(await process.wait()).toEqual({ exitCode: 3 });
  });

  it('keeps a failure when a completion marker follows it', async () => {
    const process = await spawn(
      commandsEmitting([
        { type: 'init', text: 'cmd-1' },
        { type: 'error', error: { exit_code: 2 } },
        { type: 'execution_complete' },
      ]),
    );
    expect(await process.wait()).toEqual({ exitCode: 2 });
  });

  it('does not read an empty error value as success', async () => {
    const process = await spawn(
      commandsEmitting([
        { type: 'init', text: 'cmd-1' },
        { type: 'error', error: { ename: 'CommandExecError', evalue: '' } },
      ]),
    );
    expect(await process.wait()).toEqual({ exitCode: 143 });
  });

  it('reports a signalled command as 143 and interrupts it by id only once it is known', async () => {
    const commands = commandsEmitting([
      { type: 'init', text: 'cmd-9' },
      { type: 'error', error: { evalue: '-1', exit_code: -1 } },
    ]);
    const process = await spawn(commands);
    await process.kill();
    expect(commands.interrupt).toHaveBeenCalledWith('cmd-9');
    expect(await process.wait()).toEqual({ exitCode: 143 });
  });

  it('rejects when the stream ends without an exit status', async () => {
    const process = await spawn(commandsEmitting([{ type: 'init', text: 'cmd-1' }]));
    await expect(process.wait()).rejects.toThrow(/without an exit status/);
  });

  it('rejects the spawn itself when the runtime never accepts the command', async () => {
    await expect(spawn(commandsEmitting([]))).rejects.toThrow();
  });

  it('keeps running when a reader cancels an output stream early', async () => {
    const gate = Promise.withResolvers<undefined>();
    const process = await spawn(
      commandsEmitting(
        [
          { type: 'init', text: 'cmd-1' },
          { type: 'stdout', text: 'ignored after cancel' },
          { type: 'execution_complete' },
        ],
        gate.promise,
      ),
    );
    await process.stdout.cancel();
    gate.resolve(undefined);
    expect(await process.wait()).toEqual({ exitCode: 0 });
  });

  it('rejects wait with the abort reason after an abort', async () => {
    const abort = new AbortController();
    const gate = Promise.withResolvers<undefined>();
    const commands = commandsEmitting(
      [
        { type: 'init', text: 'cmd-1' },
        { type: 'error', error: { exit_code: -1 } },
      ],
      gate.promise,
    );
    const process = await spawn(commands, abort.signal);
    abort.abort(new Error('stopped by user'));
    gate.resolve(undefined);
    await expect(process.wait()).rejects.toThrow('stopped by user');
    expect(commands.interrupt).toHaveBeenCalledWith('cmd-1');
  });
});
