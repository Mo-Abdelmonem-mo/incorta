import type { CatalogView, Limits } from '@/api/admin';
import type { AgentOption } from '@/api/types';
import { formatSeconds, formatUsd } from '@/lib/format';

export interface Pair {
  agentId: string;
  modelId: string;
}

/** Agent ids never contain a slash, so the first one separates the two. */
export const pairKey = ({ agentId, modelId }: Pair): string => `${agentId}/${modelId}`;

export function pairFromKey(key: string): Pair | undefined {
  const cut = key.indexOf('/');
  return cut <= 0 || cut === key.length - 1 ? undefined : { agentId: key.slice(0, cut), modelId: key.slice(cut + 1) };
}

/** "Claude Code · Claude Sonnet 5.5", falling back to the raw ids while the catalog loads. */
export function pairLabel(catalog: Pick<CatalogView, 'agents' | 'models'> | undefined, { agentId, modelId }: Pair): string {
  const agent = catalog?.agents.find((candidate) => candidate.id === agentId)?.label ?? agentId;
  const model = catalog?.models.find((candidate) => candidate.id === modelId)?.label ?? modelId;
  return `${agent} \u00b7 ${model}`;
}

export interface CatalogPair extends Pair {
  enabled: boolean;
  /** The provider's credential is configured on the host. */
  configured: boolean;
}

/** Every agent and model combination the catalog defines, in catalog order. */
export function catalogPairs(catalog: CatalogView): CatalogPair[] {
  return catalog.agents.flatMap((agent) =>
    catalog.models.flatMap((model) => {
      const access = model.agents.find((candidate) => candidate.agentId === agent.id);
      if (access === undefined) return [];
      const configured = catalog.providers.find((provider) => provider.id === model.providerId)?.credentialPresent === true;
      return [{ agentId: agent.id, modelId: model.id, enabled: access.enabled, configured }];
    }),
  );
}

/** The catalog in the shape the conversation components use, with only what is in use. */
export function agentOptions(catalog: CatalogView): AgentOption[] {
  return catalog.agents.map((agent) => ({
    id: agent.id,
    label: agent.label,
    models: catalog.models
      .filter((model) => model.agents.some((access) => access.agentId === agent.id && access.enabled))
      .map((model) => {
        const provider = catalog.providers.find((candidate) => candidate.id === model.providerId);
        return { id: model.id, label: model.label, provider: provider?.label ?? model.providerId, available: provider?.credentialPresent === true };
      }),
  }));
}

export type LimitField = 'anthropic' | 'openai' | 'reservation' | 'maxTurnSeconds' | 'maxActiveTurns';

/**
 * Which values are looser than the host allows, with what to say next to each. The host's
 * spending limits, turn length and number of turns are ceilings; its reservation is a floor.
 * The API applies the same rule and refuses the whole change without naming the field.
 */
export function limitProblems(limits: Limits, bounds: Limits): Partial<Record<LimitField, string>> {
  const problems: Partial<Record<LimitField, string>> = {};
  for (const provider of ['anthropic', 'openai'] as const) {
    if (limits.spendLimitMicroUsd[provider] > bounds.spendLimitMicroUsd[provider]) {
      problems[provider] = `At most ${formatUsd(bounds.spendLimitMicroUsd[provider])}, the host's limit.`;
    }
  }
  if (limits.reservationMicroUsd < bounds.reservationMicroUsd) {
    problems.reservation = `At least ${formatUsd(bounds.reservationMicroUsd)}, the host's reservation.`;
  }
  if (limits.maxTurnSeconds > bounds.maxTurnSeconds) {
    problems.maxTurnSeconds = `At most ${bounds.maxTurnSeconds} seconds (${formatSeconds(bounds.maxTurnSeconds)}), the host's limit.`;
  }
  if (limits.maxActiveTurns > bounds.maxActiveTurns) {
    problems.maxActiveTurns = `At most ${bounds.maxActiveTurns}, the host's limit.`;
  }
  return problems;
}
