import type { UIMessageChunk } from 'ai';
import type { AgentSelection, TokenUsage } from '../agents/catalog.js';
import type { SavedAgentSession } from '../sandbox/agent-session-archive.js';

export const AGENT_RUNNER = Symbol('AGENT_RUNNER');

/** A question the agent asked the user through the harness `askUserQuestions` tool. */
export interface PendingQuestion {
  toolCallId: string;
  input: unknown;
}

/** Steps between a usable sandbox and the agent's first event, in the order they happen. */
export type TurnPhase = 'agent_session' | 'prompt_ready' | 'stream_open';

/** A skill version an administrator approved, as it is handed to the agent's adapter. */
export interface TurnSkill {
  name: string;
  version: number;
  /** SHA-256 of the version's canonical content, checked again before it is handed over. */
  contentHash: string;
  description: string;
  /** The body of SKILL.md. */
  content: string;
  files: ReadonlyArray<{ path: string; content: string }>;
}

/** Settings of one attempt that reach the agent's adapter. Undefined means the adapter's default. */
export interface RuntimeSettings {
  effort: string | undefined;
  maxOutputTokens: number | undefined;
  /** How often the agent itself may repeat a provider request that failed. */
  providerRetries: number | undefined;
  skills: ReadonlyArray<TurnSkill>;
}

export interface AgentTurnRequest {
  selection: AgentSelection;
  runtime: RuntimeSettings;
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
  /**
   * True when the chat's sandbox cannot run this attempt as it is: it reaches another provider,
   * or its agent session belongs to another agent or model, or that session must not be
   * continued. The files are then copied into a new sandbox made for this attempt's provider,
   * the old sandbox is removed, and a new agent session starts.
   */
  relocate: boolean;
  /**
   * The conversation so far, as text, for an agent session that starts without a memory of it.
   * Asked for only when a new session starts in a chat that already has messages, and never
   * when the agent continues its own session.
   */
  transcript(): Promise<string | undefined>;
  /**
   * The chat's saved workspace, asked for only when it has no sandbox. Throws when one is
   * recorded but cannot be used. `session` is the agent's own conversation saved with it, given
   * only when this attempt may continue it; without one, a new session gets the transcript.
   */
  restore(): Promise<{ archive: Uint8Array; sha256: string; session?: SavedAgentSession | undefined } | undefined>;
  /** True when the caller would try elsewhere after an outage: the workspace is then compared before and after. */
  verifyUnchanged: boolean;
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

/** Statuses a provider answers with when it, or one model, cannot take the request right now. */
const UNAVAILABLE_STATUSES: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504, 529]);

export type AgentFailureKind =
  /** The provider answered with an outage or overload status. Whether a model produced anything before that is a separate question. */
  | 'provider_unavailable'
  /** The provider refused the request itself (a 4xx that is not a rate limit). */
  | 'provider_rejected'
  /** Anything else: the sandbox, the agent, the connection. Its cause is not known. */
  | 'unknown';

/**
 * An agent run that ended in an error, with the one thing the lifecycle may learn from it: the
 * provider's HTTP status, when the agent reported one. The text of the error is not kept: it
 * can quote the provider's response.
 */
export class AgentRunFailed extends Error {
  constructor(
    readonly kind: AgentFailureKind,
    readonly providerStatus: number | undefined,
    /** State to rejoin the agent process that is still in the sandbox, when it could be detached. */
    readonly agentSession: unknown,
    /**
     * True only when the workspace was compared before and after the attempt and nothing in it
     * differs. Undefined when it was not compared: that is not evidence of anything.
     */
    readonly workspaceUnchanged?: boolean,
    /**
     * True only when the agent's own event stream was watched for the whole attempt and carried
     * nothing a model produces: no text, no reasoning, no tool call or result, no finished step
     * with output. Undefined when it was not watched. Like the comparison above it is evidence
     * for one thing only; neither is proof by itself.
     */
    readonly noModelOutput?: boolean,
  ) {
    super(providerStatus === undefined ? kind : `${kind} (${providerStatus})`);
    this.name = 'AgentRunFailed';
  }
}

/** The chat's files could not be moved to a new sandbox or restored. The sandbox or saved copy they were in is untouched. */
export class WorkspaceUnavailable extends Error {
  constructor(readonly problem: string) {
    super(problem);
    this.name = 'WorkspaceUnavailable';
  }
}

/**
 * Reads the provider status out of what the pinned adapters throw. Claude Code throws the
 * CLI's text, `API Error: <status> ...`; OpenCode throws `{ name: 'APIError', data: { statusCode } }`;
 * Codex gives the CLI's text, `unexpected status <status> <reason>: ...`, as a string or as a message.
 * Anything that is not exactly one of these has no status and is never treated as an outage.
 */
function codexStatus(text: string): number | undefined {
  const match = /^unexpected status (\d{3}) /.exec(text);
  return match === null ? undefined : Number(match[1]);
}

export function classifyAgentError(error: unknown): { kind: AgentFailureKind; providerStatus: number | undefined } {
  let status: number | undefined;
  if (typeof error === 'string') {
    const match = /^API Error: (\d{3})\b/.exec(error);
    if (match !== null) status = Number(match[1]);
    else status = codexStatus(error);
  } else if (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'APIError') {
    const code = (error as { data?: { statusCode?: unknown } }).data?.statusCode;
    if (typeof code === 'number' && Number.isInteger(code)) status = code;
  } else if (typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string') {
    status = codexStatus((error as { message: string }).message);
  }
  if (status === undefined) return { kind: 'unknown', providerStatus: undefined };
  return { kind: UNAVAILABLE_STATUSES.has(status) ? 'provider_unavailable' : 'provider_rejected', providerStatus: status };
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
