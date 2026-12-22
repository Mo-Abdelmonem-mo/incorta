import type { ProviderId } from '../../src/api/admin';
import { LIVE } from '../../playwright.live.config';

/**
 * What a run of the walk-through is allowed to do, read from the environment once, and the two
 * rules about money. Nothing here talks to the application: the rules are plain functions, so a
 * dry run applies exactly the code a live run does.
 */

export const PROVIDER_IDS: ReadonlyArray<ProviderId> = ['anthropic', 'openai'];

export interface Pair {
  agent: string;
  model: string;
  agentId: string;
  modelId: string;
  provider: ProviderId;
}

/** The cheapest model of each provider in the catalog (apps/api/src/agents/catalog.ts); the precheck confirms it from the running application's own price table. */
export const CLAUDE_CODE_HAIKU: Pair = { agent: 'Claude Code', model: 'Claude Haiku 5.5', agentId: 'claude-code', modelId: 'claude-haiku-5-5', provider: 'anthropic' };
export const OPENCODE_HAIKU: Pair = { agent: 'OpenCode', model: 'Claude Haiku 5.5', agentId: 'opencode', modelId: 'claude-haiku-5-5', provider: 'anthropic' };
export const OPENCODE_MINI: Pair = { agent: 'OpenCode', model: 'GPT-5.4 mini', agentId: 'opencode', modelId: 'gpt-5.4-mini', provider: 'openai' };
export const CODEX_MINI: Pair = { agent: 'Codex', model: 'GPT-5.4 mini', agentId: 'codex', modelId: 'gpt-5.4-mini', provider: 'openai' };
/** Not the cheapest: only for what depends on this model. */
export const CODEX_SOL: Pair = { agent: 'Codex', model: 'GPT-5.6 Sol', agentId: 'codex', modelId: 'gpt-5.6-sol', provider: 'openai' };
/** Asked for and never run: the fallback scenarios switch these off, or script an outage for them, so that another pair answers. */
export const CLAUDE_CODE_SONNET: Pair = { agent: 'Claude Code', model: 'Claude Sonnet 5.5', agentId: 'claude-code', modelId: 'claude-sonnet-5-5', provider: 'anthropic' };
export const OPENCODE_GPT: Pair = { agent: 'OpenCode', model: 'GPT-5.6 Sol', agentId: 'opencode', modelId: 'gpt-5.6-sol', provider: 'openai' };
/** Switched off and on again by the administrator in an extra. No turn uses it. */
export const OPENCODE_SONNET: Pair = { agent: 'OpenCode', model: 'Claude Sonnet 5.5', agentId: 'opencode', modelId: 'claude-sonnet-5-5', provider: 'anthropic' };

/** The pairs a turn of this file is sent to. */
export const PAID_PAIRS: ReadonlyArray<Pair> = [CLAUDE_CODE_HAIKU, OPENCODE_HAIKU, OPENCODE_MINI, CODEX_MINI, CODEX_SOL];

const list = (name: string): string[] =>
  (process.env[name] ?? '').split(',').map((entry) => entry.trim()).filter((entry) => entry !== '');

/**
 * The providers this run may send a turn to. A live run has to name them: nobody pays a provider
 * by leaving a variable out. A dry run uses both stand-ins unless told otherwise.
 */
export const ENABLED: ReadonlySet<ProviderId> = ((): ReadonlySet<ProviderId> => {
  const named = list('LIVE_PROVIDERS');
  const unknown = named.filter((name) => !(PROVIDER_IDS as ReadonlyArray<string>).includes(name));
  if (unknown.length > 0) throw new Error(`LIVE_PROVIDERS names ${unknown.join(', ')}; it takes anthropic, openai or both, separated by a comma.`);
  if (named.length === 0) {
    if (LIVE) throw new Error('Set LIVE_PROVIDERS to anthropic, openai or anthropic,openai: a live run sends turns only to the providers it is told to.');
    return new Set(PROVIDER_IDS);
  }
  return new Set(named as ProviderId[]);
})();

/** Scenario ids to run on their own. Every other scenario is recorded as not selected. The precheck always runs. */
export const ONLY: ReadonlySet<string> | undefined = ((): ReadonlySet<string> | undefined => {
  const named = list('LIVE_ONLY');
  return named.length === 0 ? undefined : new Set(named);
})();

/** The extra scenarios cost turns of their own, so a live run takes them only when asked. */
export const EXTRAS = process.env['LIVE_EXTRAS'] === '1' || !LIVE;

/**
 * The most this run may let the application count against each provider, in US dollars. Both
 * are required in live mode, also for a provider that is left out: a route's fallback can send a
 * turn to it. In dry mode they are optional and, when set, enforced the same way.
 */
export const MAX_USD: Readonly<Record<ProviderId, number | undefined>> = ((): Record<ProviderId, number | undefined> => {
  const read = (name: string): number | undefined => {
    const raw = process.env[name] ?? '';
    if (raw === '') {
      if (LIVE) throw new Error(`Set ${name}: the most the application may count against that provider in this run, in US dollars.`);
      return undefined;
    }
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a number of US dollars, 0 or more.`);
    return value;
  };
  return { anthropic: read('LIVE_MAX_USD_ANTHROPIC'), openai: read('LIVE_MAX_USD_OPENAI') };
})();

/** New scenarios stop once the application has counted this share of a provider's ceiling. */
export const STOP_SHARE = 0.8;

const usd = (microUsd: number): string => `$${(microUsd / 1_000_000).toFixed(2)}`;

/**
 * Why the run must not start: a provider whose limit inside the application is looser than the
 * ceiling given for this run. Empty when every ceiling that was given holds.
 */
export function limitProblems(limitMicroUsd: Readonly<Record<ProviderId, number>>, maxUsd: Readonly<Record<ProviderId, number | undefined>>): string[] {
  const problems: string[] = [];
  for (const provider of PROVIDER_IDS) {
    const max = maxUsd[provider];
    if (max === undefined) continue;
    if (limitMicroUsd[provider] > Math.round(max * 1_000_000)) {
      problems.push(`${provider}: the application's spending limit is ${usd(limitMicroUsd[provider])}, above the ${usd(max * 1_000_000)} allowed for this run. Lower the limit first.`);
    }
  }
  return problems;
}

/** The providers for which the application has counted more than the share of the ceiling at which new scenarios stop. */
export function pastStopLine(chargedMicroUsd: Readonly<Record<ProviderId, number>>, maxUsd: Readonly<Record<ProviderId, number | undefined>>): ProviderId[] {
  return PROVIDER_IDS.filter((provider) => {
    const max = maxUsd[provider];
    return max !== undefined && chargedMicroUsd[provider] > STOP_SHARE * max * 1_000_000;
  });
}

/** How many turns a scenario starts at each provider, given the providers of this run. */
export type TurnPlan = Readonly<Record<ProviderId, number>>;
export const turns = (anthropic: number, openai: number): TurnPlan => ({ anthropic, openai });

/** The pair that answers when both, or only one, of the providers are in the run: Anthropic's if it is, otherwise OpenAI's. */
export const prefer = (anthropic: Pair, openai: Pair): Pair => (ENABLED.has('anthropic') ? anthropic : openai);
