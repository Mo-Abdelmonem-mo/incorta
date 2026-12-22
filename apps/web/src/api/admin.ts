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
  /** Whether the sandbox came from the warm pool. */
  sandboxPooled: boolean | null;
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

/** A shortcut to an agent and a model, with the effort and output limit its chats run with. */
export interface Profile {
  agentId: string;
  modelId: string;
  /** Null: the agent's own default. */
  effort: string | null;
  maxOutputTokens: number | null;
}
export type Profiles = Record<ProfileId, Profile>;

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

export const setProfile = (profileId: ProfileId, profile: Profile): Promise<CatalogView> =>
  api(`/admin/profiles/${profileId}`, { method: 'PUT', json: profile });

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
export const createPlayground = (input: { agentId: string; modelId: string; promptVersion: number | null; profileId: ProfileId | null }): Promise<Chat> =>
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
  /** The account's own limit on `chargedMicroUsd`, over all time. Null: none beyond the provider limits. */
  spendLimitMicroUsd: number | null;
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

/** Sets an account's own spending limit; `null` removes it. The application's accounting, not a cap at the provider. */
export const setUserSpendLimit = (userId: string, limitMicroUsd: number | null): Promise<void> =>
  api(`/admin/users/${encodeURIComponent(userId)}/spend-limit`, { method: 'PUT', json: { limitMicroUsd } });

/* Model routing. Mirrors apps/api/src/admin/routing.controller.ts and apps/api/src/turns/routing.ts. */

export type OperationId = 'chat' | 'playground';

export interface RoutePair {
  agentId: string;
  modelId: string;
}

export interface Route {
  enabled: boolean;
  /** What a new chat starts with until the user picks another. Null: the first one offered. */
  primary: RoutePair | null;
  /** Tried in this order when the requested model cannot be used. Empty: no fallback. */
  fallbacks: RoutePair[];
  allowedProviders: ProviderId[];
  allowedAgents: string[];
  effort: string | null;
  maxOutputTokens: number | null;
  providerRetries: number | null;
  timeoutSeconds: number | null;
  budgetMicroUsd: number | null;
  promptVersion: number | null;
  maxFallbacks: number;
  maxRetries: number;
}

export interface Breaker {
  failureThreshold: number;
  cooldownSeconds: number;
}

export interface AgentCapabilities {
  efforts: string[];
  maxOutputTokens: boolean;
  providerRetries: boolean;
}

export interface AvailabilityView {
  /** `provider/model`. */
  key: string;
  state: 'closed' | 'open' | 'half_open';
  failures: number;
  retryAt: string | null;
}

export interface RoutingView {
  operations: Array<{ id: OperationId; label: string; description: string }>;
  routes: Record<OperationId, Route>;
  breaker: Breaker;
  capabilities: Record<string, AgentCapabilities>;
  pairs: Array<{ agentId: string; agentLabel: string; modelId: string; modelLabel: string; providerId: ProviderId; enabled: boolean; configured: boolean }>;
  availability: AvailabilityView[];
  bounds: { maxTurnSeconds: number; outputTokens: { min: number; max: number }; maxFallbacks: number; maxRetries: number };
}

export interface RoutePreview {
  requested: RoutePair;
  /** Null: no model can take the turn right now. */
  effective: RoutePair | null;
  settings: { effort: string | null; maxOutputTokens: number | null; providerRetries: number | null; timeoutSeconds: number; promptVersion: number | null };
  attempts: Array<{ modelId: string; result: 'skipped' | 'failed' | 'used'; reason: string | null }>;
}

export const getRouting = (signal?: AbortSignal): Promise<RoutingView> => api('/admin/routing', { signal });

export const setRoute = (operation: OperationId, route: Route): Promise<RoutingView> =>
  api(`/admin/routing/routes/${operation}`, { method: 'PUT', json: route });

export const setBreaker = (breaker: Breaker): Promise<RoutingView> => api('/admin/routing/breaker', { method: 'PUT', json: breaker });

export const resetAvailability = (key: string): Promise<void> => api('/admin/routing/availability/reset', { method: 'POST', json: { key } });

export const previewRoute = (input: { operation: OperationId; agentId: string; modelId: string; profileId?: ProfileId | null }): Promise<RoutePreview> =>
  api('/admin/routing/preview', { method: 'POST', json: input });

/* Skills. Mirrors apps/api/src/skills. File contents are only ever fetched one file at a time. */

export interface SkillCategory {
  id: string;
  label: string;
  keywords: string[];
}

export interface SkillVersionSummary {
  version: number;
  description: string;
  contentHash: string;
  bytes: number;
  fileCount: number;
  note: string;
  createdAt: string;
  createdBy: string | null;
}

export interface SkillView {
  name: string;
  enabled: boolean;
  activeVersion: number | null;
  agents: string[];
  alwaysOn: boolean;
  categories: string[];
  updatedAt: string;
  versions: SkillVersionSummary[];
}

export interface SkillsView {
  skills: SkillView[];
  categories: SkillCategory[];
  limits: { maxFiles: number; maxFileBytes: number; maxBytes: number; extensions: string[] };
  agents: Array<{ id: string; label: string }>;
}

export interface SkillVersionDetail {
  name: string;
  version: number;
  description: string;
  content: string;
  contentHash: string;
  bytes: number;
  note: string;
  createdAt: string;
  files: Array<{ path: string; bytes: number; sha256: string }>;
}

export interface SkillImport {
  skillMd: string;
  files: Array<{ path: string; content: string; sha256?: string }>;
  note: string;
}

export const getSkills = (signal?: AbortSignal): Promise<SkillsView> => api('/admin/skills', { signal });

export const importSkill = (input: SkillImport): Promise<{ skill: SkillView; version: number }> =>
  api('/admin/skills/import', { method: 'POST', json: input });

export const updateSkill = (
  name: string,
  patch: { enabled?: boolean; agents?: string[]; alwaysOn?: boolean; categories?: string[] },
): Promise<SkillView> => api(`/admin/skills/${encodeURIComponent(name)}`, { method: 'PUT', json: patch });

export const activateSkillVersion = (name: string, version: number): Promise<SkillView> =>
  api(`/admin/skills/${encodeURIComponent(name)}/active`, { method: 'PUT', json: { version } });

export const getSkillVersion = (name: string, version: number, signal?: AbortSignal): Promise<SkillVersionDetail> =>
  api(`/admin/skills/${encodeURIComponent(name)}/versions/${String(version)}`, { signal });

export const setSkillCategories = (categories: SkillCategory[]): Promise<SkillCategory[]> =>
  api('/admin/skills/categories', { method: 'PUT', json: { categories } });

export const resolveSkills = (input: { agentId: string; prompt: string }): Promise<{
  categories: string[];
  skills: Array<{ name: string; version: number; reason: string }>;
  /** Versions held back because their stored content no longer has its hash. */
  rejected: Array<{ name: string; version: number; reason: string }>;
}> =>
  api('/admin/skills/resolve', { method: 'POST', json: input });

/* Operations on the Overview. Mirrors apps/api/src/admin/sandboxes.controller.ts and admin.service.ts. */

export interface SavedWorkspace {
  version: number;
  bytes: number;
  entries: number;
  createdAt: string;
}

/** A chat's sandbox, a stopped chat's saved workspace, or a sandbox waiting in the warm pool. Never a chat title. */
export interface AdminSandbox {
  kind: 'chat' | 'warm';
  /** Null: a stopped chat that only has a saved workspace. */
  sandboxId: string | null;
  chatId: string | null;
  ownerId: string | null;
  ownerEmail: string | null;
  providerId: string | null;
  /** What the chat is set to now. */
  agentId: string | null;
  modelId: string | null;
  turns: number;
  /** The reported tokens of the chat's turns at the price table: an estimate. */
  usageCostMicroUsd: number;
  lifecycle: 'running' | 'saving' | 'stopped' | 'warm';
  /** What the sandbox server reports; null when it is gone or was not asked. */
  runtimeState: string | null;
  createdAt: string | null;
  lastUsedAt: string | null;
  expiresAt: string | null;
  activeTurnId: string | null;
  limits: { cpu: string; memory: string };
  usage: { cpuPercent: number; memoryUsedMiB: number; memoryTotalMiB: number } | null;
  snapshot: (SavedWorkspace & { reason: string }) | null;
  /** The name of the last failed save, stop or restore. */
  error: string | null;
}

export interface SandboxesView {
  /** False when no object storage is configured: saving and stopping are refused. */
  snapshotsAvailable: boolean;
  sandboxes: AdminSandbox[];
}

export const getSandboxes = (signal?: AbortSignal): Promise<SandboxesView> => api('/admin/sandboxes', { signal });

/** Saves the chat's workspace and leaves its sandbox running. */
export const saveSandboxWorkspace = (chatId: string): Promise<SavedWorkspace> =>
  api(`/admin/sandboxes/${encodeURIComponent(chatId)}/snapshot`, { method: 'POST' });

/** Saves the workspace, then removes the sandbox. */
export const stopSandbox = (chatId: string): Promise<SavedWorkspace> => api(`/admin/sandboxes/${encodeURIComponent(chatId)}/stop`, { method: 'POST' });

/** Removes the sandbox without saving. */
export const deleteSandbox = (chatId: string): Promise<void> => api(`/admin/sandboxes/${encodeURIComponent(chatId)}`, { method: 'DELETE' });

/** One chat's turns added up. The three money figures stay apart. */
export interface ChatUsage {
  chatId: string;
  ownerId: string | null;
  ownerEmail: string | null;
  agentId: string;
  modelId: string;
  providerId: string;
  playground: boolean;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  usageCostMicroUsd: number;
  reportedCostMicroUsd: number;
  chargedMicroUsd: number;
  lastActivityAt: string;
}

export interface ChatUsagePage {
  total: number;
  limit: number;
  offset: number;
  chats: ChatUsage[];
}

export const CHAT_USAGE_PAGE_SIZE = 20;

export const getChatUsage = (offset: number, signal?: AbortSignal): Promise<ChatUsagePage> =>
  api(`/admin/usage/chats?limit=${CHAT_USAGE_PAGE_SIZE}&offset=${offset}`, { signal });

export type SeriesWindow = 'days' | 'hours';

export interface SeriesPoint {
  /** The start of the day or hour in the server's time zone: "2026-12-21" or "2026-12-21 14:00". */
  bucket: string;
  turns: number;
  failed: number;
  usageCostMicroUsd: number;
  firstOutputP50: number | null;
  firstOutputP95: number | null;
  activeP50: number | null;
  sandboxNew: number;
  sandboxPooled: number;
  sandboxReused: number;
}

export interface SeriesView {
  window: SeriesWindow;
  points: SeriesPoint[];
}

export const getSeries = (window: SeriesWindow, signal?: AbortSignal): Promise<SeriesView> => api(`/admin/series?window=${window}`, { signal });
