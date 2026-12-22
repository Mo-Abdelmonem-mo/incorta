import { useEffect, useState } from 'react';
import { createChat, getDefaultSelection, listProfiles } from '@/api/chats';
import { describeError } from '@/api/errors';
import type { AgentOption, Chat } from '@/api/types';
import { Suggestion } from '@/components/ai-elements/suggestion';
import { defaultSelection, findModel, type Selection, titleFromPrompt } from '@/features/chats/agents';
import { type Resource, useResource } from '@/lib/use-resource';
import { AgentPicker } from './AgentPicker';
import { ScreenHeader } from './ChatScreen';
import { Composer } from './Composer';
import { type Draft, EMPTY_DRAFT } from './draft';
import { ProfileShortcuts } from './ProfileShortcuts';
import { PROMPT_SUGGESTIONS } from './suggestions';

interface NewChatScreenProps {
  agents: Resource<AgentOption[]> & { reload: () => void };
  onOpenSidebar: (() => void) | undefined;
  /** The chat exists; `draft` is its first message, still to be sent. */
  onCreated: (chat: Chat, draft: Draft) => void;
}

/** Where a chat starts: pick the agent and model, write the first message. */
export function NewChatScreen({ agents, onOpenSidebar, onCreated }: NewChatScreenProps) {
  const [seed, setSeed] = useState<{ version: number; draft: Draft }>({ version: 0, draft: EMPTY_DRAFT });
  const [selection, setSelection] = useState<Selection | null>(null);
  // Set by a profile shortcut and dropped as soon as the agent or model is changed by hand.
  const [profileId, setProfileId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Shortcuts only: the screen works without them, so a failure to load them is not shown.
  const profiles = useResource((signal) => listProfiles(signal), []);

  // The pair an administrator chose for new chats to start with. Without one, or if it cannot be read, the first one offered.
  const preferred = useResource((signal) => getDefaultSelection(signal), []);

  const catalog = agents.data;
  const preferredPair = preferred.status === 'loading' ? undefined : (preferred.data ?? null);
  useEffect(() => {
    if (catalog === undefined || preferredPair === undefined) return;
    setSelection((current) => current ?? (findModel(catalog, preferredPair) === undefined ? defaultSelection(catalog) : preferredPair));
  }, [catalog, preferredPair]);

  const loadDraft = (draft: Draft): void => {
    setSeed((current) => ({ version: current.version + 1, draft }));
  };

  const start = (draft: Draft): void => {
    if (selection === null) return;
    setCreating(true);
    setError(null);
    createChat({ title: titleFromPrompt(draft.text), ...selection, profileId }).then(
      (chat) => {
        onCreated(chat, draft);
      },
      (failure: unknown) => {
        setError(describeError(failure));
        setCreating(false);
        loadDraft(draft);
      },
    );
  };

  const model = findModel(catalog ?? [], selection);
  let blockedReason: string | null = null;
  if (agents.status === 'loading') blockedReason = 'Loading the available agents...';
  else if (agents.status === 'error') blockedReason = 'The available agents could not be loaded.';
  else if (selection === null) blockedReason = 'No agent is available on this server.';
  const hint =
    model?.available === false
      ? `${model.provider} is not configured on the server, so this model cannot run until its API key is set.`
      : null;

  return (
    <section aria-label="New chat" className="flex h-full min-w-0 flex-1 flex-col bg-paper">
      <ScreenHeader onOpenSidebar={onOpenSidebar} title="New chat" />
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center-safe gap-5 overflow-y-auto p-6">
        <div className="max-w-xl text-center">
          <h2 className="font-bold text-2xl text-heading">What should the agent build?</h2>
          <p className="mt-2 text-muted-foreground text-sm">
            Each chat gets its own sandbox. The agent writes and runs code there; you watch the files and the live preview next to the
            conversation.
          </p>
        </div>
        <div aria-label="Suggested prompts" className="flex w-full max-w-3xl flex-wrap justify-center gap-2" role="group">
          {PROMPT_SUGGESTIONS.map((suggestion) => (
            <Suggestion
              className="h-auto max-w-full whitespace-normal py-1.5 text-left"
              key={suggestion}
              onClick={(text) => {
                loadDraft({ text, attachments: [] });
              }}
              suggestion={suggestion}
            />
          ))}
        </div>
        {catalog !== undefined && profiles.data !== undefined && (
          <ProfileShortcuts
            agents={catalog}
            onPick={(picked, id) => {
              setSelection(picked);
              setProfileId(id);
            }}
            pickedId={profileId}
            profiles={profiles.data}
          />
        )}
      </div>
      {(error !== null || agents.status === 'error') && (
        <p className="mx-auto w-full max-w-3xl px-5 pb-2 text-destructive text-sm" role="alert">
          {error ?? describeError(agents.error)}{' '}
          {agents.status === 'error' && (
            <button className="font-semibold underline" onClick={agents.reload} type="button">
              Try again
            </button>
          )}
        </p>
      )}
      <Composer
        blockedReason={blockedReason}
        hint={hint}
        initialDraft={seed.draft}
        isBusy={false}
        isPending={creating}
        key={seed.version}
        onSend={start}
        placeholder="Describe what to build"
      >
        {catalog !== undefined && (
          <AgentPicker
            agents={catalog}
            onChange={(picked) => {
              setSelection(picked);
              setProfileId(null);
            }}
            selection={selection}
          />
        )}
      </Composer>
    </section>
  );
}
