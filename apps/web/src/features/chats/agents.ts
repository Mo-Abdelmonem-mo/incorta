import { type AgentOption, type Chat, type ModelOption, PROFILE_IDS, PROFILE_LABELS, type ProfileId, type ProfileOption } from '@/api/types';

export interface Selection {
  agentId: string;
  modelId: string;
}

/** The first agent and model to offer: a configured model when there is one. */
export function defaultSelection(agents: ReadonlyArray<AgentOption>): Selection | null {
  const configured = agents.find((agent) => agent.models.some((model) => model.available));
  const agent = configured ?? agents.find((candidate) => candidate.models.length > 0);
  const model = agent?.models.find((candidate) => candidate.available) ?? agent?.models[0];
  return agent === undefined || model === undefined ? null : { agentId: agent.id, modelId: model.id };
}

/** Keeps the model when the new agent can run it; otherwise picks that agent's best model. */
export function selectAgent(agents: ReadonlyArray<AgentOption>, agentId: string, current: Selection | null): Selection | null {
  const agent = agents.find((candidate) => candidate.id === agentId);
  if (agent === undefined) return current;
  const kept = agent.models.find((model) => model.id === current?.modelId);
  const model = kept ?? agent.models.find((candidate) => candidate.available) ?? agent.models[0];
  return model === undefined ? null : { agentId, modelId: model.id };
}

export function findModel(agents: ReadonlyArray<AgentOption>, selection: Selection | null): ModelOption | undefined {
  return agents.find((agent) => agent.id === selection?.agentId)?.models.find((model) => model.id === selection?.modelId);
}

/** "Claude Code · Claude Sonnet 5.5", falling back to the raw ids while the catalog loads. */
export function describeChatAgent(chat: Pick<Chat, 'agentId' | 'modelId'>, agents: ReadonlyArray<AgentOption> | undefined): { agent: string; model: string } {
  const agent = agents?.find((candidate) => candidate.id === chat.agentId);
  const model = agent?.models.find((candidate) => candidate.id === chat.modelId);
  return { agent: agent?.label ?? chat.agentId, model: model?.label ?? chat.modelId };
}

/** A chat title from its first message: one line, at most 60 characters. */
export function titleFromPrompt(text: string): string {
  const line = text.trim().split(/\s*\n\s*/)[0]?.replace(/\s+/g, ' ') ?? '';
  if (line === '') return 'New chat';
  return line.length <= 60 ? line : `${line.slice(0, 57).trimEnd()}...`;
}

export interface ProfileChoice {
  id: ProfileId;
  label: string;
  /** What the shortcut sets, when it can be used. */
  selection: Selection | null;
  /** "Claude Code · Claude Haiku 5.5", when the combination is known. */
  detail: string | null;
  /** Why the shortcut cannot be used, in words for the user. Null when it can. */
  unavailable: string | null;
}

/**
 * The four profile shortcuts, always all four and in the same order. One whose combination an
 * administrator has taken out of use is not sent by the server; one whose provider has no
 * credential is sent as not available. Both are shown, disabled, with the reason.
 */
export function profileChoices(profiles: ReadonlyArray<ProfileOption>, agents: ReadonlyArray<AgentOption>): ProfileChoice[] {
  return PROFILE_IDS.map((id) => {
    const label = PROFILE_LABELS[id];
    const profile = profiles.find((candidate) => candidate.id === id);
    const agent = agents.find((candidate) => candidate.id === profile?.agentId);
    const model = agent?.models.find((candidate) => candidate.id === profile?.modelId);
    if (profile === undefined || agent === undefined || model === undefined) {
      return { id, label, selection: null, detail: null, unavailable: 'Not offered right now' };
    }
    const detail = `${agent.label} \u00b7 ${model.label}${profile.effort === null ? '' : ` \u00b7 ${profile.effort} effort`}`;
    if (!profile.available) return { id, label, selection: null, detail, unavailable: `${model.provider} is not configured` };
    return { id, label, selection: { agentId: profile.agentId, modelId: profile.modelId }, detail, unavailable: null };
  });
}
