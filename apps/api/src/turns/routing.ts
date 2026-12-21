import { z } from 'zod';
import { type AgentId, type AgentSelection, CAPABILITIES, MODELS, PROVIDERS, type ProviderId, resolveSelection } from '../agents/catalog.js';

/**
 * The operations that make a model request of their own. There are two, and both are agent
 * turns: a user's chat and a trial run in the control center. Everything else an agent does
 * inside a turn (planning, coding, its own session title) is the agent's business: the pinned
 * adapters take one model per turn, so none of it can be routed separately and nothing here
 * pretends otherwise. Chat titles are cut from the first message, without a model.
 */
export const OPERATION_IDS = ['chat', 'playground'] as const;
export type OperationId = (typeof OPERATION_IDS)[number];

export const OPERATIONS: Readonly<Record<OperationId, { label: string; description: string }>> = {
  chat: { label: 'Chat turn', description: "A user's message to the agent of their chat. The user chooses the agent and model per chat." },
  playground: { label: 'Playground turn', description: 'A trial run an administrator starts in the control center.' },
};

export interface Pair {
  agentId: string;
  modelId: string;
}

export interface Route {
  /** Off: no turn of this operation starts. Running turns are not touched. */
  enabled: boolean;
  /** The agent and model a new chat starts with until the user picks another. Null: the first one offered. */
  primary: Pair | null;
  /** Models tried, in this order, when the requested one cannot be used. Empty: no fallback. */
  fallbacks: Pair[];
  allowedProviders: ProviderId[];
  allowedAgents: AgentId[];
  effort: string | null;
  maxOutputTokens: number | null;
  /** How often the agent itself repeats a failed provider request. Null: the agent's default. */
  providerRetries: number | null;
  /** Seconds one turn may run. Null: the limit from Limits & Security. */
  timeoutSeconds: number | null;
  /** Total this operation may be charged, by this application's accounting. Null: only the provider limits. */
  budgetMicroUsd: number | null;
  /** Instructions version for this operation. Null: the active one. */
  promptVersion: number | null;
  /** How many other models one turn may move on to. */
  maxFallbacks: number;
  /** How many times one turn may try the same model again after an outage answer. */
  maxRetries: number;
}

export interface Breaker {
  /** Outage answers in a row, for one model, after which it is not tried for a while. */
  failureThreshold: number;
  cooldownSeconds: number;
}

export interface Routing {
  routes: Record<OperationId, Route>;
  breaker: Breaker;
}

const ALL_PROVIDERS = Object.keys(PROVIDERS) as ProviderId[];
const ALL_AGENTS = Object.keys(CAPABILITIES) as AgentId[];

const DEFAULT_ROUTE: Route = {
  enabled: true,
  primary: null,
  fallbacks: [],
  allowedProviders: ALL_PROVIDERS,
  allowedAgents: ALL_AGENTS,
  effort: null,
  maxOutputTokens: null,
  providerRetries: null,
  timeoutSeconds: null,
  budgetMicroUsd: null,
  promptVersion: null,
  maxFallbacks: 1,
  maxRetries: 0,
};

/** Nothing falls back and nothing is overridden until an administrator says so. */
export const DEFAULT_ROUTING: Routing = {
  routes: { chat: DEFAULT_ROUTE, playground: DEFAULT_ROUTE },
  breaker: { failureThreshold: 3, cooldownSeconds: 60 },
};

export const MAX_FALLBACKS = 3;
export const MAX_RETRIES = 2;
export const OUTPUT_TOKEN_BOUNDS = { min: 256, max: 64_000 } as const;

const pair = z.object({ agentId: z.string().min(1).max(60), modelId: z.string().min(1).max(60) });
export const routeSchema = z.object({
  enabled: z.boolean(),
  primary: pair.nullable(),
  fallbacks: z.array(pair).max(MAX_FALLBACKS),
  allowedProviders: z.array(z.enum(ALL_PROVIDERS as [ProviderId, ...ProviderId[]])).min(1),
  allowedAgents: z.array(z.enum(ALL_AGENTS as [AgentId, ...AgentId[]])).min(1),
  effort: z.string().min(1).max(20).nullable(),
  maxOutputTokens: z.number().int().min(OUTPUT_TOKEN_BOUNDS.min).max(OUTPUT_TOKEN_BOUNDS.max).nullable(),
  providerRetries: z.number().int().min(0).max(10).nullable(),
  timeoutSeconds: z.number().int().min(10).nullable(),
  budgetMicroUsd: z.number().int().min(0).nullable(),
  promptVersion: z.number().int().positive().nullable(),
  maxFallbacks: z.number().int().min(0).max(MAX_FALLBACKS),
  maxRetries: z.number().int().min(0).max(MAX_RETRIES),
});
export const breakerSchema = z.object({
  failureThreshold: z.number().int().min(1).max(10),
  cooldownSeconds: z.number().int().min(5).max(3600),
});
export const routingSchema = z.object({ routes: z.object({ chat: routeSchema, playground: routeSchema }), breaker: breakerSchema });

/** The settings of one attempt that reach the adapter. */
export interface RouteSettings {
  effort: string | null;
  maxOutputTokens: number | null;
  providerRetries: number | null;
}

/** Names the first setting the agent's adapter cannot pass on, if any. */
export function unsupportedSetting(agentId: AgentId, settings: RouteSettings): string | undefined {
  const supported = CAPABILITIES[agentId];
  if (settings.effort !== null && !supported.efforts.includes(settings.effort)) return 'effort';
  if (settings.maxOutputTokens !== null && !supported.maxOutputTokens) return 'maxOutputTokens';
  if (settings.providerRetries !== null && !supported.providerRetries) return 'providerRetries';
  return undefined;
}

/** True when the route lets this operation use this agent and provider at all. */
export function routeAllows(route: Route, selection: AgentSelection): boolean {
  return route.allowedAgents.includes(selection.agent.id) && route.allowedProviders.includes(selection.provider.id);
}

/**
 * Why a route cannot be saved, or undefined. A setting is refused when any agent the route
 * allows cannot pass it on, and a fallback is refused when no chat could ever use it.
 */
export function routeProblem(route: Route): { code: string; message: string } | undefined {
  for (const agentId of route.allowedAgents) {
    const setting = unsupportedSetting(agentId, route);
    if (setting !== undefined) {
      return { code: 'unsupported_parameter', message: `${setting} is not supported by ${agentId}. Remove it, or do not allow that agent for this operation.` };
    }
  }
  const pairs = [...route.fallbacks, ...(route.primary === null ? [] : [route.primary])];
  for (const { agentId, modelId } of pairs) {
    const selection = resolveSelection(agentId, modelId);
    if (selection === undefined) return { code: 'unsupported_selection', message: `${agentId} cannot run ${modelId}.` };
    if (!routeAllows(route, selection)) {
      return { code: 'not_allowed_by_route', message: `${agentId} with ${modelId} is outside the agents and providers this operation allows.` };
    }
  }
  const keys = route.fallbacks.map(({ agentId, modelId }) => `${agentId}/${modelId}`);
  if (new Set(keys).size !== keys.length) return { code: 'invalid_input', message: 'A fallback is listed twice.' };
  return undefined;
}

/**
 * The pairs a turn may move on to when the requested one cannot be used, in the route's order.
 *
 * Any pair of the catalog qualifies, on any agent and provider. A sandbox reaches one provider,
 * fixed when it is created, and an agent's session belongs to the agent that made it, so a turn
 * that moves on gets a new sandbox for the new provider with the chat's files copied into it,
 * and a new agent session that is given the conversation so far (see the turn lifecycle).
 */
export function fallbacksFor(route: Route, requested: AgentSelection): AgentSelection[] {
  const found: AgentSelection[] = [];
  for (const { agentId, modelId } of route.fallbacks) {
    const selection = resolveSelection(agentId, modelId);
    if (selection === undefined) continue;
    if (selection.agent.id === requested.agent.id && selection.model.id === requested.model.id) continue;
    found.push(selection);
  }
  return found.slice(0, route.maxFallbacks);
}

/** Every pair of the catalog the route allows. */
export function pairsAllowed(route: Route): AgentSelection[] {
  return MODELS.flatMap((model) => model.agents.map((agentId) => resolveSelection(agentId, model.id)))
    .filter((selection): selection is AgentSelection => selection !== undefined && routeAllows(route, selection));
}
