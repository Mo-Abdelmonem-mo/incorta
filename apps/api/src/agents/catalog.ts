/**
 * The agents, providers and models this deployment allows, and which combinations are valid.
 *
 * This is the single place a combination is authorised. It is static for now; when admin
 * management arrives it becomes the seed and shape of what an administrator edits. A model
 * a user asks for is never trusted: it is looked up here on the backend.
 */

export type ProviderId = 'anthropic' | 'openai';
export type AgentId = 'claude-code' | 'opencode' | 'codex';

/** The only requests a provider credential may be attached to. */
export interface BrokerPolicy {
  host: string;
  methods: ReadonlyArray<string>;
  /** Exact request paths. The query string is not part of the match. */
  paths: ReadonlyArray<string>;
  /** The request header that carries the credential. */
  header: string;
}

export interface ProviderDefinition {
  id: ProviderId;
  label: string;
  /** Name of the backend environment variable that holds the credential. Never its value. */
  credentialEnv: string;
  broker: BrokerPolicy;
}

/** USD per million tokens. */
export interface ModelPricing {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ModelDefinition {
  id: string;
  label: string;
  provider: ProviderId;
  agents: ReadonlyArray<AgentId>;
  pricing: ModelPricing;
}

export interface AgentDefinition {
  id: AgentId;
  label: string;
}

/**
 * Identifies the price table a cost was computed with, so stored costs stay explainable
 * after prices change. Prices are the providers' published list prices, read on 2026-12-21
 * (5-minute cache writes). Claude Haiku 5.5 is cheaper for requests of up to 100K prompt
 * tokens (0.10 / 0.50 / 0.01 / 0.125); a turn's usage arrives as one total, not per request,
 * so the higher tier is used and a Haiku estimate is an upper bound, never an understatement.
 */
export const PRICING_VERSION = '2026-12-21';

export const PROVIDERS: Readonly<Record<ProviderId, ProviderDefinition>> = {
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic',
    credentialEnv: 'ANTHROPIC_API_KEY',
    broker: {
      host: 'api.anthropic.com',
      methods: ['POST'],
      paths: ['/v1/messages'],
      header: 'x-api-key',
    },
  },
  openai: {
    id: 'openai',
    label: 'OpenAI',
    credentialEnv: 'OPENAI_API_KEY',
    broker: {
      host: 'api.openai.com',
      methods: ['POST'],
      paths: ['/v1/responses'],
      header: 'authorization',
    },
  },
};

export const AGENTS: Readonly<Record<AgentId, AgentDefinition>> = {
  'claude-code': { id: 'claude-code', label: 'Claude Code' },
  opencode: { id: 'opencode', label: 'OpenCode' },
  codex: { id: 'codex', label: 'Codex' },
};

export const MODELS: ReadonlyArray<ModelDefinition> = [
  {
    id: 'claude-sonnet-5-5',
    label: 'Claude Sonnet 5.5',
    provider: 'anthropic',
    agents: ['claude-code', 'opencode'],
    pricing: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  },
  {
    id: 'claude-haiku-5-5',
    label: 'Claude Haiku 5.5',
    provider: 'anthropic',
    agents: ['claude-code', 'opencode'],
    pricing: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
  },
  {
    id: 'gpt-5.6-sol',
    label: 'GPT-5.6 Sol',
    provider: 'openai',
    agents: ['opencode', 'codex'],
    pricing: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 },
  },
  {
    id: 'gpt-5.4-mini',
    label: 'GPT-5.4 mini',
    provider: 'openai',
    agents: ['opencode', 'codex'],
    pricing: { input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: 0 },
  },
];

/**
 * Which run-time settings an agent's adapter passes on to the provider. Each entry was observed
 * on the provider request itself with the pinned adapters (the integration suite asserts it):
 * Claude Code sends effort as `output_config.effort` and the output limit as `max_tokens`;
 * OpenCode sends effort as `reasoning.effort` (OpenAI) or `output_config.effort` (Anthropic) and
 * has no setting for the output limit or for its own retries. A setting that is not listed
 * here is refused, never dropped silently.
 */
export interface AgentCapabilities {
  efforts: ReadonlyArray<string>;
  maxOutputTokens: boolean;
  /** Whether the number of provider requests the agent repeats by itself can be set. */
  providerRetries: boolean;
}

export const CAPABILITIES: Readonly<Record<AgentId, AgentCapabilities>> = {
  'claude-code': { efforts: ['low', 'medium', 'high'], maxOutputTokens: true, providerRetries: true },
  opencode: { efforts: ['low', 'medium', 'high'], maxOutputTokens: false, providerRetries: false },
  // Codex sends effort as `reasoning.effort`; its adapter has no setting for the other two.
  codex: { efforts: ['low', 'medium', 'high'], maxOutputTokens: false, providerRetries: false },
};

export interface AgentSelection {
  agent: AgentDefinition;
  provider: ProviderDefinition;
  model: ModelDefinition;
}

/** Returns the selection only if this agent may run this model. */
export function resolveSelection(agentId: string, modelId: string): AgentSelection | undefined {
  const model = MODELS.find((candidate) => candidate.id === modelId);
  if (model === undefined) return undefined;
  const agentIdTyped = model.agents.find((candidate) => candidate === agentId);
  if (agentIdTyped === undefined) return undefined;
  return { agent: AGENTS[agentIdTyped], provider: PROVIDERS[model.provider], model };
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** Cost in millionths of a US dollar. `inputTokens` excludes cached tokens. */
export function costMicroUsd(pricing: ModelPricing, usage: TokenUsage): number {
  return Math.ceil(
    usage.inputTokens * pricing.input +
      usage.outputTokens * pricing.output +
      usage.cacheReadTokens * pricing.cacheRead +
      usage.cacheWriteTokens * pricing.cacheWrite,
  );
}
