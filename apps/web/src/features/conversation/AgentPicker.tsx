import { useId } from 'react';
import type { AgentOption, Chat } from '@/api/types';
import { PromptInputSelect, PromptInputSelectContent, PromptInputSelectItem, PromptInputSelectTrigger, PromptInputSelectValue } from '@/components/ai-elements/prompt-input';
import { describeChatAgent, selectAgent, type Selection } from '@/features/chats/agents';

interface AgentPickerProps {
  agents: ReadonlyArray<AgentOption>;
  selection: Selection | null;
  onChange: (selection: Selection | null) => void;
  /** Why nothing can be chosen right now. Both pickers are disabled and described by it. */
  disabledReason?: string | null;
}

/** Chooses the agent and one of the models it can run: for a new chat, and for the next turn of an existing one. */
export function AgentPicker({ agents, selection, onChange, disabledReason = null }: AgentPickerProps) {
  const reasonId = useId();
  const agent = agents.find((candidate) => candidate.id === selection?.agentId);
  const describedBy = disabledReason === null ? undefined : reasonId;
  return (
    <>
      {disabledReason !== null && (
        <span className="sr-only" id={reasonId}>
          {disabledReason}
        </span>
      )}
      <PromptInputSelect
        disabled={disabledReason !== null}
        onValueChange={(agentId) => {
          onChange(selectAgent(agents, agentId, selection));
        }}
        value={selection?.agentId ?? ''}
      >
        <PromptInputSelectTrigger aria-describedby={describedBy} aria-label="Agent" className="h-8 min-w-0 max-w-full" title={disabledReason ?? undefined}>
          <PromptInputSelectValue placeholder="Agent" />
        </PromptInputSelectTrigger>
        <PromptInputSelectContent>
          {agents.map((option) => (
            <PromptInputSelectItem key={option.id} value={option.id}>
              {option.label}
            </PromptInputSelectItem>
          ))}
        </PromptInputSelectContent>
      </PromptInputSelect>
      <PromptInputSelect
        disabled={agent === undefined || disabledReason !== null}
        onValueChange={(modelId) => {
          if (selection !== null) onChange({ agentId: selection.agentId, modelId });
        }}
        value={selection?.modelId ?? ''}
      >
        <PromptInputSelectTrigger aria-describedby={describedBy} aria-label="Model" className="h-8 min-w-0 max-w-full" title={disabledReason ?? undefined}>
          <PromptInputSelectValue placeholder="Model" />
        </PromptInputSelectTrigger>
        <PromptInputSelectContent>
          {(agent?.models ?? []).map((model) => (
            <PromptInputSelectItem key={model.id} value={model.id}>
              {model.label}
              <span className="text-muted-foreground text-xs">
                {model.provider}
                {model.available ? '' : ' · not configured'}
              </span>
            </PromptInputSelectItem>
          ))}
        </PromptInputSelectContent>
      </PromptInputSelect>
    </>
  );
}

/** The agent and model of a chat as text: where they cannot be changed, and while the pickers have nothing to offer yet. */
export function AgentLabel({ chat, agents, fixed = true }: { chat: Pick<Chat, 'agentId' | 'modelId'>; agents: ReadonlyArray<AgentOption> | undefined; fixed?: boolean }) {
  const { agent, model } = describeChatAgent(chat, agents);
  return (
    <p className="truncate px-1 text-muted-foreground text-xs" title={fixed ? 'The agent and model are fixed for this chat' : undefined}>
      <span className="sr-only">Agent and model: </span>
      {agent} · {model}
    </p>
  );
}
