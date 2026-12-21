import { api } from './client';
import type { Chat, ProfileId, TurnUsage } from './types';

/**
 * The control center's API. Every route needs an administrator; the server decides that on
 * each request. The shapes mirror apps/api/src/admin. None of them carries message content.
 */

export type ProviderId = 'anthropic' | 'openai';

/** Sums over a set of turns. The three money figures are different things and are never added. */
export interface UsageTotals {
  turns: number;
  completed: number;
  failed: number;
  cancelled: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Reported tokens at the price table: an estimate. */
  usageCostMicroUsd: number;
  /** Cost the agent itself reported, where it reports one. */
  reportedCostMicroUsd: number;
  /** Reservation accounting: what counts against the spending limits. */
  chargedMicroUsd: number;
}

/** Medians and 95th percentiles in milliseconds. Null when no turn has the measurement. */
export interface LatencyStats {
  firstOutputP50: number | null;
  firstOutputP95: number | null;
  sandboxColdP50: number | null;
  sandboxColdP95: number | null;
  sandboxWarmP50: number | null;
  sandboxPooledP50: number | null;
  sandboxPooledP95: number | null;
  activeP50: number | null;
  activeP95: number | null;
}

export interface TurnRecord extends TurnUsage {
  chatId: string | null;
  ownerId: string;
  providerId: string;
  errorCode: string | null;
  playground: boolean;
  promptVersion: number | null;
}

export interface Overview {
  days: number;
  totals: UsageTotals;
  latency: LatencyStats;
  byModel: Array<UsageTotals & LatencyStats & { agentId: string; modelId: string; providerId: string }>;
  byDay: Array<{ day: string; turns: number; usageCostMicroUsd: number; chargedMicroUsd: number }>;
  providers: Array<{ id: ProviderId; label: string; limitMicroUsd: number; chargedMicroUsd: number }>;
  activeTurns: TurnRecord[];
  recentTurns: TurnRecord[];
  paused: boolean;
}

/** USD per million tokens. */
export interface ModelPricing {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export type Profiles = Record<ProfileId, { agentId: string; modelId: string }>;

export interface CatalogView {
  pricingVersion: string;
  providers: Array<{
    id: ProviderId;
    label: string;
    /** The name of the host variable that holds the credential. Never its value. */
    credentialReference: string;
    credentialPresent: boolean;
    broker: { host: string; methods: string[]; paths: string[] };
  }>;
  agents: Array<{ id: string; label: string }>;
  models: Array<{
    id: string;
    label: string;
    providerId: ProviderId;
    pricing: ModelPricing;
    agents: Array<{ agentId: string; enabled: boolean }>;
  }>;
  profiles: Profiles;
  activePromptVersion: number | null;
}

export interface Limits {
  spendLimitMicroUsd: Record<ProviderId, number>;
  reservationMicroUsd: number;
  maxTurnSeconds: number;
  maxActiveTurns: number;
}

export interface LimitsView {
  limits: Limits;
  /** The host's configuration: the loosest values that can be set here. */
  bounds: Limits;
  paused: boolean;
  /** Stored settings that cannot be read. While any is listed, no turn can start. */
  damaged: ReadonlyArray<string>;
  /** Sandboxes created ahead of time and not yet given to a chat. */
  pool: {
    target: number;
    replenishing: boolean;
    destinations: ReadonlyArray<{ host: string; ready: number }>;
    creating: number;
    lastFailure: string | null;
  };
  fixed: {
    questionWaitSeconds: number;
    sandboxCpu: string;
    sandboxMemory: string;
    sandboxLifetimeSeconds: number;
    rateLimits: {
      signInsPerQuarterHour: number;
      turnsPerMinute: number;
      adminRequestsPerMinute: number;
    };
  };
}

export interface PromptVersion {
  version: number;
  body: string;
  note: string;
  createdAt: string;
}

export interface PromptList {
  versions: PromptVersion[];
  activeVersion: number | null;
}

export interface AuditRecord {
  id: number;
  at: string;
  actorEmail: string | null;
  action: string;
  target: string | null;
  detail: unknown;
}

export const MAX_PROMPT_BODY_CHARS = 8000;
export const MAX_PROMPT_NOTE_CHARS = 200;
export const AUDIT_PAGE_SIZE = 50;

export const getOverview = (days: number, signal?: AbortSignal): Promise<Overview> =>
  api(`/admin/overview?days=${days}`, { signal });

export const stopTurnAsAdmin = (turnId: string): Promise<void> =>
  api(`/admin/turns/${encodeURIComponent(turnId)}/stop`, { method: 'POST' });

export const getCatalog = (signal?: AbortSignal): Promise<CatalogView> => api('/admin/catalog', { signal });

export const setAccess = (agentId: string, modelId: string, enabled: boolean): Promise<CatalogView> =>
  api('/admin/access', { method: 'PUT', json: { agentId, modelId, enabled } });

export const setProfile = (profileId: ProfileId, agentId: string, modelId: string): Promise<CatalogView> =>
  api(`/admin/profiles/${profileId}`, { method: 'PUT', json: { agentId, modelId } });

export const getPrompts = (signal?: AbortSignal): Promise<PromptList> => api('/admin/prompts', { signal });

/** Stores a new version. It is not used until it is made active. */
export const createPrompt = (body: string, note: string): Promise<PromptVersion> =>
  api('/admin/prompts', { method: 'POST', json: { body, note } });

/** Chooses the version new turns use. `null` removes the added instructions. */
export const activatePrompt = (version: number | null): Promise<{ activeVersion: number | null }> =>
  api('/admin/prompts/active', { method: 'PUT', json: { version } });

export const getLimits = (signal?: AbortSignal): Promise<LimitsView> => api('/admin/limits', { signal });

export const setLimits = (limits: Limits): Promise<LimitsView> => api('/admin/limits', { method: 'PUT', json: limits });

/** Stops new turns from starting, or allows them again. Running turns continue. */
export const setPaused = (paused: boolean): Promise<LimitsView> => api('/admin/pause', { method: 'PUT', json: { paused } });

/** Pauses new turns, then stops every running one. Resolves to how many were stopped. */
export const emergencyStop = (): Promise<{ stopped: number }> => api('/admin/emergency-stop', { method: 'POST' });

/** Starts a trial chat owned by the administrator. `promptVersion` null follows the active version. */
export const createPlayground = (input: { agentId: string; modelId: string; promptVersion: number | null }): Promise<Chat> =>
  api('/admin/playground', { method: 'POST', json: input });

export const listPlaygroundRuns = (signal?: AbortSignal): Promise<TurnRecord[]> => api('/admin/playground', { signal });

export const getAudit = (before?: number, signal?: AbortSignal): Promise<AuditRecord[]> =>
  api(`/admin/audit?limit=${AUDIT_PAGE_SIZE}${before === undefined ? '' : `&before=${before}`}`, { signal });

export interface UserAccount {
  id: string;
  email: string;
  role: 'user' | 'admin';
  createdAt: string;
  /** Null while the account may sign in. */
  disabledAt: string | null;
  activeSessions: number;
  lastSignInAt: string | null;
  chats: number;
  turns: number;
  chargedMicroUsd: number;
  lastTurnAt: string | null;
}

export interface UsersView {
  users: UserAccount[];
  /** Accounts from before sign-in was required: kept, and reachable by nobody. */
  earlier: { accounts: number; chats: number; turns: number; chargedMicroUsd: number; lastTurnAt: string | null };
}

export const getUsers = (signal?: AbortSignal): Promise<UsersView> => api('/admin/users', { signal });

/** Creates a regular user. The password in the answer is shown once and cannot be read again. */
export const createUser = (email: string): Promise<{ id: string; email: string; password: string }> =>
  api('/admin/users', { method: 'POST', json: { email } });

export const setUserEnabled = (userId: string, enabled: boolean): Promise<void> =>
  api(`/admin/users/${encodeURIComponent(userId)}/status`, { method: 'PUT', json: { enabled } });

export const resetUserPassword = (userId: string): Promise<{ password: string }> =>
  api(`/admin/users/${encodeURIComponent(userId)}/password-reset`, { method: 'POST' });

export const revokeUserSessions = (userId: string): Promise<{ revoked: number }> =>
  api(`/admin/users/${encodeURIComponent(userId)}/sessions/revoke`, { method: 'POST' });
