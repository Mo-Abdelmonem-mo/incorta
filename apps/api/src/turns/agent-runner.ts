import type { UIMessageChunk } from 'ai';
import type { AgentSelection, TokenUsage } from '../agents/catalog.js';

export const AGENT_RUNNER = Symbol('AGENT_RUNNER');

/** A question the agent asked the user through the harness `askUserQuestions` tool. */
export interface PendingQuestion {
  toolCallId: string;
  input: unknown;
}

/** Steps between a usable sandbox and the agent's first event, in the order they happen. */
export type TurnPhase = 'agent_session' | 'prompt_ready' | 'stream_open';

export interface AgentTurnRequest {
  selection: AgentSelection;
  /** The provider credential. It may be given to the credential broker and to nothing else. */
  apiKey: string;
  prompt: string;
  /** Instructions an administrator added for every agent. Undefined when there are none. */
  instructions: string | undefined;
  /** Files the user attached to this message. They are copied into the workspace. */
  attachments: ReadonlyArray<{ id: string; name: string; data: Uint8Array }>;
  /** The chat's sandbox and agent session from earlier turns; undefined on the first turn. */
  sandboxId: string | undefined;
  agentSession: unknown;
  abortSignal: AbortSignal;
  /** Delivers one piece of the assistant message. A rejection means the turn must stop. */
  emit(chunk: UIMessageChunk): Promise<void>;
  /** Called as soon as a new sandbox exists, so the chat keeps it even if the turn then fails. */
  onSandbox(sandboxId: string): Promise<void>;
  /**
   * Called once the sandbox can be used. `created` is false when the chat already had it;
   * `pooled` says a new one was taken from the warm pool and not created for this turn.
   */
  onSandboxReady(created: boolean, pooled?: boolean): void;
  /** Marks a step of starting the agent as reached. Names only; used for timing. */
  onPhase?(phase: TurnPhase): void;
  /** Hands a question to the user and resolves with the answer. Rejects if the turn is stopped. */
  askUser(question: PendingQuestion): Promise<unknown>;
}

export interface AgentTurnOutcome {
  /** State to pass back as `agentSession` on the chat's next turn. */
  agentSession: unknown;
  usage: TokenUsage | undefined;
  /** Cost as reported by the agent itself, when it reports one. Informational only. */
  reportedCostMicroUsd: number | undefined;
}

/**
 * Runs one agent turn. The turn lifecycle depends on this and not on the harness, so the
 * lifecycle can be tested with a scripted agent and no sandbox.
 *
 * `emit` receives the content chunks only: the lifecycle adds the start, finish, abort and
 * error framing itself.
 */
export interface AgentRunner {
  run(request: AgentTurnRequest): Promise<AgentTurnOutcome>;
  /** Removes any provider credential still held for a sandbox whose turn did not end cleanly. */
  revokeCredentials(sandboxId: string): Promise<void>;
  /** Removes a sandbox whose agent can no longer be trusted to have stopped. */
  destroySandbox(sandboxId: string): Promise<void>;
}
