import type { ExecdCommands, RunCommandOpts, ServerStreamEvent } from '@alibaba-group/opensandbox';
import type { Experimental_SandboxProcess as SandboxProcess } from '@ai-sdk/provider-utils';

/** Exit code reported when a process is terminated by `kill()` or an abort signal. */
const TERMINATED_EXIT_CODE = 143;

const encoder = new TextEncoder();

function exitCodeFromErrorEvent(event: ServerStreamEvent): number {
  const error = event.error ?? {};
  const candidates = [error['exit_code'], Number(error['evalue'])];
  const exitCode = candidates.find(
    (value): value is number => typeof value === 'number' && Number.isInteger(value),
  );
  // execd reports -1 for a signalled process; shells conventionally report 128 + signal.
  return exitCode === undefined || exitCode < 0 ? TERMINATED_EXIT_CODE : exitCode;
}

/**
 * Starts a command through OpenSandbox's streaming command API and exposes it as a
 * harness process handle. The returned promise settles once the runtime has accepted
 * the command, so a caller never holds a handle it cannot kill.
 */
export function spawnSandboxProcess(options: {
  commands: ExecdCommands;
  command: string;
  runOptions: RunCommandOpts;
  abortSignal?: AbortSignal | undefined;
}): Promise<SandboxProcess> {
  const { commands, command, runOptions, abortSignal } = options;
  const streamAbort = new AbortController();

  let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
  let stderrController!: ReadableStreamDefaultController<Uint8Array>;
  const stdout = new ReadableStream<Uint8Array>({ start: (c) => void (stdoutController = c) });
  const stderr = new ReadableStream<Uint8Array>({ start: (c) => void (stderrController = c) });

  const started = Promise.withResolvers<string>();
  const exited = Promise.withResolvers<{ exitCode: number }>();
  // A caller may only read the streams and never await the exit; that must not crash the process.
  exited.promise.catch(() => undefined);

  let commandId: string | undefined;
  let killRequested = false;

  const kill = async (): Promise<void> => {
    killRequested = true;
    if (commandId === undefined) {
      streamAbort.abort();
      return;
    }
    try {
      await commands.interrupt(commandId);
    } catch {
      // The command already exited; interrupting it again is a no-op by contract.
    }
  };

  const onAbort = (): void => void kill();
  abortSignal?.addEventListener('abort', onAbort, { once: true });

  const pump = async (): Promise<void> => {
    let exitCode: number | undefined;
    for await (const event of commands.runStream(command, runOptions, streamAbort.signal)) {
      switch (event.type) {
        case 'init':
          commandId = event.text;
          if (commandId !== undefined) started.resolve(commandId);
          break;
        case 'stdout':
          if (event.text !== undefined) stdoutController.enqueue(encoder.encode(event.text));
          break;
        case 'stderr':
          if (event.text !== undefined) stderrController.enqueue(encoder.encode(event.text));
          break;
        case 'execution_complete':
          exitCode = 0;
          break;
        case 'error':
          exitCode = exitCodeFromErrorEvent(event);
          break;
        default:
          break;
      }
    }
    if (exitCode === undefined) {
      throw new Error('The sandbox command stream ended without an exit status.');
    }
    exited.resolve({ exitCode });
  };

  pump()
    .catch((error: unknown) => {
      if (killRequested) {
        exited.resolve({ exitCode: TERMINATED_EXIT_CODE });
        return;
      }
      started.reject(error);
      exited.reject(error);
    })
    .finally(() => {
      abortSignal?.removeEventListener('abort', onAbort);
      started.reject(new Error('The sandbox command ended before it was accepted.'));
      stdoutController.close();
      stderrController.close();
    });

  if (abortSignal?.aborted === true) onAbort();

  return started.promise.then(() => ({
    stdout,
    stderr,
    wait: () =>
      abortSignal === undefined
        ? exited.promise
        : exited.promise.then((result) => {
            if (abortSignal.aborted) throw abortSignal.reason;
            return result;
          }),
    kill,
  }));
}
