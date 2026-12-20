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
  /** Absolute URL on 127.0.0.1 of the dev server inside the sandbox. */
  previewUrl: string | null;
  previewLive: boolean;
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
