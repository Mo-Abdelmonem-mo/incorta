import type { UIMessage } from 'ai';

/** Shapes returned by the API. They mirror apps/api and are validated nowhere else. */

export interface Chat {
  id: string;
  title: string;
  agentId: string;
  providerId: string;
  modelId: string;
  createdAt: string;
  updatedAt: string;
}

export interface ModelOption {
  id: string;
  label: string;
  provider: string;
  /** Whether the provider's credential is configured on the server. */
  available: boolean;
}

export interface AgentOption {
  id: string;
  label: string;
  models: ModelOption[];
}

export type ActiveTurnStatus = 'running' | 'awaiting_answer';

export interface ActiveTurn {
  id: string;
  status: ActiveTurnStatus;
  assistantMessageId: string;
  pendingQuestion: { toolCallId: string; input: unknown } | null;
  errorCode: string | null;
}

export interface OpenChat {
  chat: Chat;
  messages: UIMessage[];
  activeTurn: ActiveTurn | null;
}

export type SandboxStatus = 'none' | 'starting' | 'ready' | 'error';

export interface SandboxView {
  status: SandboxStatus;
  /** Whether something answers on the sandbox's preview port. The address is asked for separately. */
  previewLive: boolean;
  /** Whether the sandbox was stopped with its files saved. Missing: the server does not report it. */
  lifecycle?: SandboxLifecycle;
}

export interface SandboxLifecycle {
  state: 'none' | 'running' | 'saving' | 'stopped';
  savedAt: string | null;
  error: string | null;
}

/** Where the chat's owner loads its preview from, for a few minutes: the preview gateway, on its own origin. */
export interface PreviewSession {
  url: string;
  expiresAt: string;
}

export interface WorkspaceEntry {
  name: string;
  path: string;
  type: 'file' | 'directory' | 'symlink';
  size: number;
}

export interface WorkspaceListing {
  path: string;
  entries: WorkspaceEntry[];
  truncated: boolean;
}

export interface WorkspaceFile {
  path: string;
  size: number;
  kind: 'text' | 'image' | 'binary';
  mediaType: string | null;
  content: string | null;
  truncated: boolean;
}

export interface Attachment {
  id: string;
  name: string;
  mediaType: string;
  size: number;
}

export type TurnStatus = 'running' | 'awaiting_answer' | 'completed' | 'failed' | 'cancelled' | 'interrupted';

/** What a turn used and how long it took. Every measurement may be missing. */
export interface TurnUsage {
  id: string;
  assistantMessageId: string;
  status: TurnStatus;
  agentId: string;
  modelId: string;
  /** Token counts as the agent reported them. Null when it reported none. */
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  /** The reported tokens at the price table, in millionths of a US dollar: an estimate. */
  usageCostMicroUsd: number | null;
  /** Reservation accounting: what the turn counts against the spending limit. */
  chargedMicroUsd: number | null;
  startedAt: string;
  finishedAt: string | null;
  /** Running time without the time spent waiting for answers. Null while the turn runs. */
  activeMs: number | null;
  waitingMs: number;
  firstOutputMs: number | null;
  sandboxReadyMs: number | null;
  sandboxCreated: boolean | null;
  /** The chat's model, when another one answered this turn. Null when `modelId` is the one asked for. */
  requestedModelId: string | null;
  /** The chat's agent, when another one answered this turn. Null or missing when `agentId` is the one asked for. */
  requestedAgentId?: string | null;
  runtime: TurnRuntime | null;
}

export interface TurnAttempt {
  /** Missing on turns recorded before a fallback could change the agent: it is the turn's agent then. */
  agentId?: string;
  modelId: string;
  result: 'skipped' | 'failed' | 'used';
  reason: string | null;
  providerStatus?: number;
}

/** The settings a turn ran with and the skills it was given. Names, versions and numbers only. */
export interface TurnRuntime {
  operation: 'chat' | 'playground';
  profileId: string | null;
  effort: string | null;
  maxOutputTokens: number | null;
  providerRetries: number | null;
  timeoutSeconds: number;
  promptVersion: number | null;
  skills: Array<{ name: string; version: number; contentHash: string; reason: string }>;
  skillsOutcome: 'none' | 'provisioned' | 'not_reached';
  /** Skills a tool call of the turn was seen reading or running a file of. Missing on older turns. */
  skillsUsed?: string[];
  skillsRejected: Array<{ name: string; version: number; reason: string }>;
  attempts: TurnAttempt[];
}

export const PROFILE_IDS = ['fast', 'balanced', 'quality', 'economy'] as const;
export type ProfileId = (typeof PROFILE_IDS)[number];

export const PROFILE_LABELS: Readonly<Record<ProfileId, string>> = {
  fast: 'Fast',
  balanced: 'Balanced',
  quality: 'Quality',
  economy: 'Economy',
};

/** A preset an administrator maintains. One whose pair is out of use is not listed at all. */
export interface ProfileOption {
  id: ProfileId;
  agentId: string;
  modelId: string;
  /** The effort the profile's chats run with. Null: the agent's default. */
  effort: string | null;
  /** Whether the provider's credential is configured on the server. */
  available: boolean;
}
