import { useCallback, useMemo, useState } from 'react';
import { type CatalogView, createPlayground, getCatalog, getPrompts, listPlaygroundRuns, type PromptList } from '@/api/admin';
import { openChat } from '@/api/chats';
import { type OpenChat, PROFILE_IDS, PROFILE_LABELS, type ProfileId } from '@/api/types';
import { ErrorBoundary } from '@/components/error-boundary';
import { Button } from '@/components/ui/button';
import { ChatSession } from '@/features/conversation/ChatSession';
import { useResource } from '@/lib/use-resource';
import { agentOptions, pairKey, pairLabel } from './catalog';
import { TurnTable } from './OverviewScreen';
import { PageHeader, PickField, ResourceView, Section, useAdminFailure, useRefreshable } from './parts';

/** Follows whatever version is active when each turn starts. */
const ACTIVE = 'active';

/** No profile: the agent, the model and the route's own settings. */
const NO_PROFILE = 'none';

const noDraft = (): undefined => undefined;
const ignoreTurnState = (): void => undefined;

/** Tries an agent, a model, a prompt version and a profile in a chat of the administrator's own. */
export function PlaygroundScreen() {
  const setup = useResource(async (signal) => {
    const [catalog, prompts] = await Promise.all([getCatalog(signal), getPrompts(signal)]);
    return { catalog, prompts };
  }, []);
  const runs = useRefreshable((signal) => listPlaygroundRuns(signal), []);

  return (
    <>
      <PageHeader
        description="Try an agent, a model, a prompt version or a profile without changing what users get. Each run is a real turn: it uses a sandbox, calls the provider and is charged against the spending limit like any other turn."
        title="Playground"
      />
      <ResourceView name="The playground" resource={setup}>
        {({ catalog, prompts }) => <PlaygroundBody catalog={catalog} onRan={runs.refresh} prompts={prompts} />}
      </ResourceView>
      <Section
        description="Your playground turns, newest first. Runs with different starting conditions are not directly comparable: the prompt you typed, a new, pooled or reused sandbox, the effort, earlier turns in the same run and the provider's load all change the numbers. Tokens are as reported by the agent, and the cost is an estimate from them."
        title="Compare runs"
      >
        <ResourceView name="The runs" resource={runs}>
          {(data) => <TurnTable catalog={setup.data?.catalog} label="Playground runs" promptColumn turns={data} />}
        </ResourceView>
      </Section>
    </>
  );
}

function PlaygroundBody({ catalog, prompts, onRan }: { catalog: CatalogView; prompts: PromptList; onRan: () => void }) {
  const describe = useAdminFailure();
  const agents = useMemo(() => agentOptions(catalog), [catalog]);
  const first = agents.find((agent) => agent.models.some((model) => model.available)) ?? agents.find((agent) => agent.models.length > 0);
  const [agentId, setAgentId] = useState(first?.id ?? '');
  const [modelId, setModelId] = useState((first?.models.find((model) => model.available) ?? first?.models[0])?.id ?? '');
  const [prompt, setPrompt] = useState(ACTIVE);
  const [profileId, setProfileId] = useState<ProfileId | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [run, setRun] = useState<OpenChat | null>(null);

  const agent = agents.find((candidate) => candidate.id === agentId);
  const model = agent?.models.find((candidate) => candidate.id === modelId);
  const promptVersion = prompt === ACTIVE ? null : Number(prompt);
  const settled = useCallback(() => {
    onRan();
  }, [onRan]);

  const start = (): void => {
    if (agent === undefined || model === undefined) return;
    setStarting(true);
    setError(null);
    createPlayground({ agentId, modelId, promptVersion, profileId })
      .then((chat) => openChat(chat.id))
      .then(setRun, (failure: unknown) => {
        setError(describe(failure));
      })
      .finally(() => {
        setStarting(false);
      });
  };

  if (run !== null) {
    return (
      <Section
        actions={
          <Button
            onClick={() => {
              setRun(null);
              onRan();
            }}
            size="sm"
            variant="outline"
          >
            New run
          </Button>
        }
        description={`${pairLabel(catalog, run.chat)}${profileId === null ? '' : `, ${PROFILE_LABELS[profileId]} profile`}. Prompt: ${promptVersion === null ? 'the active version when each turn starts' : `version ${promptVersion}`}. This chat is yours and is not listed with ordinary chats.`}
        title="Run"
      >
        <div className="flex h-[34rem] max-h-[70vh] min-h-0 flex-col overflow-hidden rounded-lg border bg-paper">
          <ErrorBoundary className="min-h-0 flex-1" region="The run">
            <ChatSession
              agents={agents}
              chatId={run.chat.id}
              key={run.chat.id}
              onSettled={settled}
              onTurnState={ignoreTurnState}
              opened={run}
              takeInitialDraft={noDraft}
            />
          </ErrorBoundary>
        </div>
      </Section>
    );
  }

  const offered = new Set(agents.flatMap((option) => option.models.map((entry) => pairKey({ agentId: option.id, modelId: entry.id }))));
  const profileOptions = [
    { value: NO_PROFILE, label: 'None' },
    ...PROFILE_IDS.map((id) => ({ value: id, label: PROFILE_LABELS[id], disabled: !offered.has(pairKey(catalog.profiles[id])) })),
  ];
  const promptOptions = [
    {
      value: ACTIVE,
      label: prompts.activeVersion === null ? 'Active version (now: no added instructions)' : `Active version (now: version ${prompts.activeVersion})`,
    },
    ...prompts.versions.map((version) => ({
      value: String(version.version),
      label: `Version ${version.version}${version.note === '' ? '' : `: ${version.note.length > 40 ? `${version.note.slice(0, 40)}...` : version.note}`}`,
    })),
  ];

  return (
    <Section description="A run is a chat with one agent, one model and one prompt version, fixed when it starts. A profile sets the agent and the model, and adds its effort and answer size; changing either drops it." title="Start a run">
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
        <PickField
          label="Profile"
          onChange={(next) => {
            const picked = PROFILE_IDS.find((id) => id === next) ?? null;
            setProfileId(picked);
            if (picked === null) return;
            setAgentId(catalog.profiles[picked].agentId);
            setModelId(catalog.profiles[picked].modelId);
          }}
          options={profileOptions}
          value={profileId ?? NO_PROFILE}
        />
        <PickField
          label="Agent"
          onChange={(next) => {
            setProfileId(null);
            const target = agents.find((candidate) => candidate.id === next);
            setAgentId(next);
            if (target?.models.some((candidate) => candidate.id === modelId) !== true) {
              setModelId((target?.models.find((candidate) => candidate.available) ?? target?.models[0])?.id ?? '');
            }
          }}
          options={agents.map((option) => ({ value: option.id, label: option.label, disabled: option.models.length === 0 }))}
          value={agentId}
        />
        <PickField
          disabled={agent === undefined}
          label="Model"
          onChange={(next) => {
            setProfileId(null);
            setModelId(next);
          }}
          options={(agent?.models ?? []).map((option) => ({
            value: option.id,
            label: option.available ? option.label : `${option.label} (${option.provider} not configured)`,
          }))}
          value={modelId}
        />
        <PickField label="Prompt version" onChange={setPrompt} options={promptOptions} value={prompt} />
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Button disabled={starting || agent === undefined || model === undefined} onClick={start}>
          {starting ? 'Starting...' : 'Start run'}
        </Button>
        {model?.available === false && (
          <p className="text-muted-foreground text-sm">{model.provider} is not configured on the host, so a turn with this model will be refused.</p>
        )}
        {error !== null && (
          <p className="text-destructive text-sm" role="alert">
            {error}
          </p>
        )}
      </div>
    </Section>
  );
}
