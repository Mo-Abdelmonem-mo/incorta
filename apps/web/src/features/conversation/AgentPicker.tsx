import type { AgentOption, Chat } from '@/api/types';
import { PromptInputSelect, PromptInputSelectContent, PromptInputSelectItem, PromptInputSelectTrigger, PromptInputSelectValue } from '@/components/ai-elements/prompt-input';
import { describeChatAgent, selectAgent, type Selection } from '@/features/chats/agents';

interface AgentPickerProps {
  agents: ReadonlyArray<AgentOption>;
  selection: Selection | null;
  onChange: (selection: Selection | null) => void;
}

/** Chooses the agent and one of the models it can run. Only offered before a chat exists. */
export function AgentPicker({ agents, selection, onChange }: AgentPickerProps) {
  const agent = agents.find((candidate) => candidate.id === selection?.agentId);
  return (
    <>
      <PromptInputSelect
        onValueChange={(agentId) => {
          onChange(selectAgent(agents, agentId, selection));
        }}
        value={selection?.agentId ?? ''}
      >
        <PromptInputSelectTrigger aria-label="Agent" className="h-8 min-w-0 max-w-full">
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
        disabled={agent === undefined}
        onValueChange={(modelId) => {
          if (selection !== null) onChange({ agentId: selection.agentId, modelId });
        }}
        value={selection?.modelId ?? ''}
      >
        <PromptInputSelectTrigger aria-label="Model" className="h-8 min-w-0 max-w-full">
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

/** The agent and model of an existing chat. They are fixed when the chat is created. */
export function AgentLabel({ chat, agents }: { chat: Chat; agents: ReadonlyArray<AgentOption> | undefined }) {
  const { agent, model } = describeChatAgent(chat, agents);
  return (
    <p className="truncate px-1 text-muted-foreground text-xs" title="The agent and model are fixed for this chat">
      <span className="sr-only">Agent and model: </span>
      {agent} · {model}
    </p>
  );
}
