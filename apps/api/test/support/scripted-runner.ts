import { type AgentRunner, AgentRunFailed, type AgentTurnOutcome, type AgentTurnRequest } from '../../src/turns/agent-runner.js';

/**
 * A deterministic agent for testing the turn lifecycle without a sandbox or a model.
 * It is not an agent integration: what it proves is how the backend handles a turn.
 *
 * The prompt selects the behaviour:
 *   "words:N"  emits N words, pausing between them
 *   "hold"     emits one word and then waits until `release()` is called
 *   "ask"      asks the user a question and echoes the answer
 *   "crash"    emits one word and throws
 *   "stuck"    emits one word and never returns, even when stopped
 *   "usage:I:O" replies and reports I input and O output tokens
 *   "flood"    emits text chunks without end
 *   "down:A,B"  the provider answers 503 for models A and B before anything is produced; others reply
 *   "flaky:N"   the provider answers 503 to the first N runs of this prompt, then replies
 *   "downafter" emits one word, then the provider answers 503
 *   "rejected"  the provider refuses the request with 400 before anything is produced
 *   "dirty:A,B" like "down", but the workspace was found changed after the failed attempt
 *   "unsure:A,B" like "down", but the workspace was not compared at all
 *
 * A sandbox is modelled as an id that carries the provider it was made for: a run that is told
 * to relocate gets a new id, and `moves` records from which sandbox to which.
 */
export class ScriptedRunner implements AgentRunner {
  readonly runs: AgentTurnRequest[] = [];
  readonly revoked: string[] = [];
  readonly destroyed: string[] = [];
  /** Workspace moves, as the real runner would make them: old sandbox, new sandbox, new provider. */
  readonly moves: Array<{ from: string; to: string; providerId: string }> = [];
  /** What each run was handed as the conversation so far, when it started a new session. */
  readonly transcripts: Array<string | undefined> = [];
  /** Sandboxes restored from a saved workspace. */
  readonly restored: string[] = [];
  /** Number of "hold" turns that have emitted their first word and are now waiting. */
  holding = 0;
  private gate = Promise.withResolvers<undefined>();

  release(): void {
    this.gate.resolve(undefined);
    this.gate = Promise.withResolvers<undefined>();
  }

  revokeCredentials(sandboxId: string): Promise<void> {
    this.revoked.push(sandboxId);
    return Promise.resolve();
  }

  destroySandbox(sandboxId: string): Promise<void> {
    this.destroyed.push(sandboxId);
    return Promise.resolve();
  }

  async run(request: AgentTurnRequest): Promise<AgentTurnOutcome> {
    this.runs.push(request);
    const turnNumber = (typeof request.agentSession === 'number' ? request.agentSession : 0) + 1;
    if (request.sandboxId === undefined || request.relocate) {
      const created = `sandbox-${crypto.randomUUID()}`;
      if (request.sandboxId === undefined) {
        if ((await request.restore()) !== undefined) this.restored.push(created);
      } else {
        this.moves.push({ from: request.sandboxId, to: created, providerId: request.selection.provider.id });
      }
      await request.onSandbox(created);
      if (request.sandboxId !== undefined) this.destroyed.push(request.sandboxId);
    }
    request.onSandboxReady(request.sandboxId === undefined || request.relocate);
    // As the real runner: only a session that starts now is given the conversation so far.
    this.transcripts.push(request.agentSession === undefined ? await request.transcript() : undefined);

    const say = async (id: string, words: string[], pauseMs = 0): Promise<void> => {
      await request.emit({ type: 'text-start', id });
      for (const word of words) {
        await request.emit({ type: 'text-delta', id, delta: word });
        if (pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
        request.abortSignal.throwIfAborted();
      }
      await request.emit({ type: 'text-end', id });
    };
    const aborted = new Promise<never>((_, reject) => {
      request.abortSignal.addEventListener('abort', () => {
        reject(request.abortSignal.reason as Error);
      }, { once: true });
    });
    // Only the "hold" script waits on it.
    aborted.catch(() => undefined);

    const [script, argument] = request.prompt.split(':');
    if (script === 'words') {
      await say('t1', Array.from({ length: Number(argument) }, (_, index) => `w${index} `), 20);
    } else if (script === 'hold') {
      await say('t1', ['before ']);
      this.holding += 1;
      await Promise.race([this.gate.promise, aborted]);
      await say('t2', ['after']);
    } else if (script === 'ask') {
      const toolCallId = `question-${crypto.randomUUID()}`;
      const input = { questions: [{ id: 'q1', question: 'Blue or green?' }] };
      await request.emit({ type: 'tool-input-available', toolCallId, toolName: 'askUserQuestions', input });
      const output = await request.askUser({ toolCallId, input });
      await request.emit({ type: 'tool-output-available', toolCallId, output });
      await say('t1', [`answer=${JSON.stringify(output)}`]);
    } else if (script === 'flood') {
      await request.emit({ type: 'text-start', id: 't1' });
      for (;;) await request.emit({ type: 'text-delta', id: 't1', delta: 'x'.repeat(4096) });
    } else if (script === 'usage') {
      await say('t1', ['reported ']);
      const [, input, output] = request.prompt.split(':');
      return {
        agentSession: turnNumber,
        usage: { inputTokens: Number(input), outputTokens: Number(output), cacheReadTokens: 0, cacheWriteTokens: 0 },
        reportedCostMicroUsd: 1,
      };
    } else if (script === 'stuck') {
      await say('t1', ['stuck ']);
      this.holding += 1;
      await new Promise<never>(() => undefined);
    } else if ((script === 'down' || script === 'dirty' || script === 'unsure' || script === 'spoke') && (argument ?? '').split(',').some((name) => name === request.selection.model.id || name === `${request.selection.agent.id}/${request.selection.model.id}`)) {
      // down: proven idle. dirty: the workspace differs. unsure: nothing was compared or watched. spoke: files the same, but a model answered.
      throw new AgentRunFailed(
        'provider_unavailable',
        503,
        turnNumber,
        script === 'unsure' ? undefined : script !== 'dirty' && request.verifyUnchanged,
        script === 'unsure' ? undefined : script !== 'spoke',
      );
    } else if (script === 'flaky' && this.runs.filter((run) => run.prompt === request.prompt).length <= Number(argument)) {
      throw new AgentRunFailed('provider_unavailable', 503, turnNumber, request.verifyUnchanged, true);
    } else if (script === 'downafter') {
      await say('t1', ['partial ']);
      throw new AgentRunFailed('provider_unavailable', 529, request.agentSession, undefined, false);
    } else if (script === 'rejected') {
      throw new AgentRunFailed('provider_rejected', 400, request.agentSession);
    } else if (script === 'crash') {
      await say('t1', ['partial ']);
      throw new Error('scripted failure with a secret-looking detail: sk-not-a-real-key');
    } else {
      await say('t1', [`turn ${turnNumber}: ${request.prompt}`]);
    }
    return {
      agentSession: turnNumber,
      usage: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 },
      reportedCostMicroUsd: undefined,
    };
  }
}
