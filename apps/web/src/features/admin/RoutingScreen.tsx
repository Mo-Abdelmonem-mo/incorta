import { type ReactNode, type SyntheticEvent, useId, useState } from 'react';
import {
  type AgentCapabilities,
  type AvailabilityView,
  type Breaker,
  type CatalogView,
  getCatalog,
  getPrompts,
  getRouting,
  type OperationId,
  previewRoute,
  type PromptList,
  type ProviderId,
  resetAvailability,
  type Route,
  type RoutePair,
  type RoutePreview,
  type RoutingView,
  setBreaker,
  setRoute,
} from '@/api/admin';
import { PROFILE_IDS, PROFILE_LABELS, type ProfileId } from '@/api/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { attemptReasonText } from '@/features/chats/agents';
import { useFocusInvalid } from '@/lib/focus-invalid';
import { formatCount, formatSeconds, parseUsd, usdInputValue } from '@/lib/format';
import { useResource } from '@/lib/use-resource';
import { cn } from '@/lib/utils';
import { pairFromKey, pairKey } from './catalog';
import { DataTable, EmptyRow, FieldNote, NUM, PageHeader, PickField, ResourceView, Section, Tag, TD, TH, useAdminFailure } from './parts';

/** Select values that stand for "nothing chosen". A select cannot hold an empty value. */
const FIRST_OFFERED = 'first';
const AGENT_DEFAULT = 'default';
const ACTIVE_VERSION = 'active';
const NO_PROFILE = 'none';

export type RoutedSetting = 'effort' | 'maxOutputTokens' | 'providerRetries';

/**
 * For each setting that has a value, the allowed agents whose adapter cannot pass it on. An
 * agent that is not in `capabilities` supports nothing. The API applies the same rule.
 */
export function unsupportedBy(
  capabilities: Readonly<Record<string, AgentCapabilities>>,
  allowedAgents: ReadonlyArray<string>,
  values: { effort: string | null; maxOutputTokens: number | null; providerRetries: number | null },
): Record<RoutedSetting, string[]> {
  const { effort } = values;
  const lacking = (supports: (agent: AgentCapabilities) => boolean): string[] =>
    allowedAgents.filter((agentId) => {
      const agent = capabilities[agentId];
      return agent === undefined || !supports(agent);
    });
  return {
    effort: effort === null ? [] : lacking((agent) => agent.efforts.includes(effort)),
    maxOutputTokens: values.maxOutputTokens === null ? [] : lacking((agent) => agent.maxOutputTokens),
    providerRetries: values.providerRetries === null ? [] : lacking((agent) => agent.providerRetries),
  };
}

/** The list with the entry at `index` moved by `delta` places. Unchanged when it would leave the list. */
export function moveFallback<T>(list: ReadonlyArray<T>, index: number, delta: number): T[] {
  const next = [...list];
  const target = index + delta;
  const moved = next[index];
  if (moved === undefined || !Number.isInteger(index) || !Number.isInteger(target) || target < 0 || target >= next.length) return next;
  next.splice(index, 1);
  next.splice(target, 0, moved);
  return next;
}

// The line under an answer uses the same words, so they live with the chat helpers.
export { attemptReasonText };

/**
 * What a fallback on another agent or provider does, and when a fallback is used at all. Said
 * where the order is edited, because the order alone does not tell.
 */
export const FALLBACK_BEHAVIOUR =
  'A fallback on another provider or agent runs in a new sandbox for that provider; files are carried over and the conversation so far is passed as context. It is used only before anything was sent, or after an outage answer when nothing was produced and no file changed. Otherwise the turn stops and you decide.';

/** Which run-time settings an agent's adapter can pass on to its provider, in words. */
export function capabilityHint(agent: AgentCapabilities | undefined): string {
  if (agent === undefined) return 'nothing is known about its settings';
  return [
    agent.efforts.length === 0 ? 'no effort setting' : `effort ${agent.efforts.join(', ')}`,
    agent.maxOutputTokens ? 'answer size' : 'no answer-size setting',
    agent.providerRetries ? 'its own retries' : 'no setting for its own retries',
  ].join('; ');
}

const twoDigits = (part: number): string => String(part).padStart(2, '0');

/** Whether a model is being tried, in words. With `now`, a time that has passed is not shown. */
export function availabilityText(view: Pick<AvailabilityView, 'state' | 'retryAt'>, now?: Date): string {
  if (view.state === 'closed') return 'Available';
  if (view.state === 'half_open') return 'Trying one request';
  const retryAt = view.retryAt === null ? undefined : new Date(view.retryAt);
  if (retryAt === undefined || Number.isNaN(retryAt.getTime())) return 'Not tried for now';
  if (now !== undefined && retryAt.getTime() <= now.getTime()) return 'Tried again on the next request';
  return `Not tried until ${twoDigits(retryAt.getHours())}:${twoDigits(retryAt.getMinutes())}:${twoDigits(retryAt.getSeconds())}`;
}

/** "A", "A and B", "A, B and C". */
export function listInWords(items: ReadonlyArray<string>): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1] ?? ''}`;
}

/** A route as the form holds it: numbers as typed, "nothing chosen" as a select value. */
export interface RouteForm {
  enabled: boolean;
  primary: string;
  fallbacks: RoutePair[];
  allowedProviders: ProviderId[];
  allowedAgents: string[];
  effort: string;
  maxOutputTokens: string;
  providerRetries: string;
  timeoutSeconds: string;
  budget: string;
  promptVersion: string;
  maxFallbacks: string;
  maxRetries: string;
}

export type RouteField =
  | 'primary'
  | 'fallbacks'
  | 'allowedProviders'
  | 'allowedAgents'
  | 'maxOutputTokens'
  | 'providerRetries'
  | 'timeoutSeconds'
  | 'budget'
  | 'maxFallbacks'
  | 'maxRetries';

const optionalText = (value: number | null): string => (value === null ? '' : String(value));

export const toRouteForm = (route: Route): RouteForm => ({
  enabled: route.enabled,
  primary: route.primary === null ? FIRST_OFFERED : pairKey(route.primary),
  fallbacks: route.fallbacks,
  allowedProviders: route.allowedProviders,
  allowedAgents: route.allowedAgents,
  effort: route.effort ?? AGENT_DEFAULT,
  maxOutputTokens: optionalText(route.maxOutputTokens),
  providerRetries: optionalText(route.providerRetries),
  timeoutSeconds: optionalText(route.timeoutSeconds),
  budget: route.budgetMicroUsd === null ? '' : usdInputValue(route.budgetMicroUsd),
  promptVersion: route.promptVersion === null ? ACTIVE_VERSION : String(route.promptVersion),
  maxFallbacks: String(route.maxFallbacks),
  maxRetries: String(route.maxRetries),
});

const wholeNumber = (text: string): number | undefined => (/^\d{1,9}$/.test(text.trim()) ? Number(text.trim()) : undefined);

/**
 * Reads the form into a route, with what is wrong next to each field that cannot be saved.
 * Whether an agent can pass a setting on is a separate question, answered by `unsupportedBy`.
 */
export function readRouteForm(form: RouteForm, view: Pick<RoutingView, 'pairs' | 'bounds'>): { route: Route; problems: Partial<Record<RouteField, string>> } {
  const { bounds, pairs } = view;
  const problems: Partial<Record<RouteField, string>> = {};
  const required = (field: RouteField, text: string, max: number): number => {
    const parsed = wholeNumber(text);
    if (parsed === undefined || parsed > max) problems[field] = `Enter a whole number from 0 to ${max}.`;
    return parsed ?? 0;
  };
  const optional = (field: RouteField, text: string, min: number, max: number): number | null => {
    if (text.trim() === '') return null;
    const parsed = wholeNumber(text);
    if (parsed === undefined || parsed < min || parsed > max) problems[field] = `Enter a whole number from ${min} to ${max}, or leave it empty.`;
    return parsed ?? null;
  };
  const allowed = (pair: RoutePair): boolean => {
    const known = pairs.find((candidate) => candidate.agentId === pair.agentId && candidate.modelId === pair.modelId);
    return known !== undefined && form.allowedAgents.includes(known.agentId) && form.allowedProviders.includes(known.providerId);
  };

  if (form.allowedAgents.length === 0) problems.allowedAgents = 'Tick at least one agent.';
  if (form.allowedProviders.length === 0) problems.allowedProviders = 'Tick at least one provider.';
  const primary = form.primary === FIRST_OFFERED ? null : (pairFromKey(form.primary) ?? null);
  if (primary !== null && !allowed(primary)) problems.primary = 'This combination is outside the agents and providers ticked above. Pick another one.';
  if (form.fallbacks.length > bounds.maxFallbacks) problems.fallbacks = `At most ${bounds.maxFallbacks} fallbacks. Remove one.`;
  else if (!form.fallbacks.every(allowed)) problems.fallbacks = 'A fallback is outside the agents and providers ticked above. Remove it or tick its agent and provider.';

  let budgetMicroUsd: number | null = null;
  if (form.budget.trim() !== '') {
    budgetMicroUsd = parseUsd(form.budget) ?? null;
    if (budgetMicroUsd === null) problems.budget = 'Enter an amount in US dollars, such as 25 or 0.5, or leave it empty.';
  }
  const promptVersion = form.promptVersion === ACTIVE_VERSION ? null : Number(form.promptVersion);

  const route: Route = {
    enabled: form.enabled,
    primary,
    fallbacks: form.fallbacks,
    allowedProviders: form.allowedProviders,
    allowedAgents: form.allowedAgents,
    effort: form.effort === AGENT_DEFAULT ? null : form.effort,
    maxOutputTokens: optional('maxOutputTokens', form.maxOutputTokens, bounds.outputTokens.min, bounds.outputTokens.max),
    providerRetries: optional('providerRetries', form.providerRetries, 0, 10),
    timeoutSeconds: optional('timeoutSeconds', form.timeoutSeconds, 10, bounds.maxTurnSeconds),
    budgetMicroUsd,
    promptVersion: Number.isInteger(promptVersion) ? promptVersion : null,
    maxFallbacks: required('maxFallbacks', form.maxFallbacks, bounds.maxFallbacks),
    maxRetries: required('maxRetries', form.maxRetries, bounds.maxRetries),
  };
  return { route, problems };
}

export interface Message {
  text: string;
  error: boolean;
}

/** What a request led to: a success is a status, a failure an alert. */
export function Outcome({ message, className }: { message: Message | null; className?: string }) {
  return (
    <div className={cn('min-w-0 text-sm', className)}>
      <p className="text-muted-foreground" role="status">
        {message?.error === false ? message.text : ''}
      </p>
      {message?.error === true && (
        <p className="text-destructive" role="alert">
          {message.text}
        </p>
      )}
    </div>
  );
}

interface TextFieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  error?: string | undefined;
  hint?: ReactNode;
  inputMode?: 'numeric' | 'decimal' | 'text';
  disabled?: boolean;
  maxLength?: number;
  className?: string;
}

/** A labelled one-line field with its error and its hint tied to it. */
export function TextField({ label, value, onChange, error, hint, inputMode = 'text', disabled = false, maxLength, className }: TextFieldProps) {
  const id = useId();
  const described = [error === undefined ? '' : `${id}-error`, hint === undefined ? '' : `${id}-hint`].filter((part) => part !== '').join(' ');
  return (
    <div className={cn('grid min-w-0 content-start gap-1.5', className)}>
      <label className="font-semibold text-sm" htmlFor={id}>
        {label}
      </label>
      <Input
        aria-describedby={described === '' ? undefined : described}
        aria-invalid={error !== undefined}
        autoComplete="off"
        className={cn('bg-paper', inputMode !== 'text' && 'tabular-nums')}
        disabled={disabled}
        id={id}
        inputMode={inputMode}
        maxLength={maxLength}
        onChange={(event) => {
          onChange(event.target.value);
        }}
        value={value}
      />
      {error !== undefined && (
        <FieldNote error id={`${id}-error`}>
          {error}
        </FieldNote>
      )}
      {hint !== undefined && <FieldNote id={`${id}-hint`}>{hint}</FieldNote>}
    </div>
  );
}

interface CheckGroupProps {
  legend: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  selected: ReadonlyArray<string>;
  onChange: (selected: string[]) => void;
  error?: string | undefined;
  disabled?: boolean;
  /** Shown in place of the boxes when there is nothing to tick. */
  empty?: string;
}

/** Several boxes under one legend. The order of what is ticked follows the order of the options. */
export function CheckGroup({ legend, options, selected, onChange, error, disabled = false, empty }: CheckGroupProps) {
  const id = useId();
  return (
    <fieldset aria-describedby={error === undefined ? undefined : `${id}-error`} className="min-w-0" data-invalid={error === undefined ? undefined : 'true'} disabled={disabled}>
      <legend className="mb-1.5 font-semibold text-sm">{legend}</legend>
      {options.length === 0 && empty !== undefined ? (
        <p className="text-muted-foreground text-sm">{empty}</p>
      ) : (
        <div className="flex flex-wrap gap-x-4 gap-y-2">
          {options.map((option) => (
            <label className="inline-flex min-w-0 items-center gap-2 text-foreground text-sm" key={option.value}>
              <input
                checked={selected.includes(option.value)}
                className="size-4 shrink-0 accent-primary"
                onChange={(event) => {
                  const ticked = new Set(selected);
                  if (event.target.checked) ticked.add(option.value);
                  else ticked.delete(option.value);
                  onChange(options.map((candidate) => candidate.value).filter((value) => ticked.has(value)));
                }}
                type="checkbox"
              />
              {option.label}
            </label>
          ))}
        </div>
      )}
      {error !== undefined && (
        <div className="mt-1.5">
          <FieldNote error id={`${id}-error`}>
            {error}
          </FieldNote>
        </div>
      )}
    </fieldset>
  );
}

interface Setup {
  routing: RoutingView;
  prompts: PromptList;
  catalog: CatalogView;
}

/** Which model a turn starts on, what it may move on to, and the settings a turn runs with. */
export function RoutingScreen() {
  const setup = useResource<Setup>(async (signal) => {
    const [routing, prompts, catalog] = await Promise.all([getRouting(signal), getPrompts(signal), getCatalog(signal)]);
    return { routing, prompts, catalog };
  }, []);
  const { set } = setup;

  return (
    <>
      <PageHeader
        description="Two operations make a model request of their own, and both are agent turns: a chat turn and a playground turn. The user still chooses the agent and model for each chat. What an agent does inside a turn, such as planning, coding and naming its session, uses that one model and cannot be routed separately. A fallback is another agent and model from the ordered list below, on any allowed provider; it never replays work a turn has already done."
        title="Model Routing"
      />
      <ResourceView name="The routing settings" resource={setup}>
        {(data) => {
          const changed = (routing: RoutingView): void => {
            set({ ...data, routing });
          };
          return (
            <>
              <AvailabilitySection catalog={data.catalog} onChanged={changed} view={data.routing} />
              {data.routing.operations.map((operation) => (
                <OperationSection catalog={data.catalog} key={operation.id} onChanged={changed} operation={operation} prompts={data.prompts} view={data.routing} />
              ))}
              <PreviewSection view={data.routing} />
            </>
          );
        }}
      </ResourceView>
    </>
  );
}

type PairInfo = RoutingView['pairs'][number];

const pairText = (pair: PairInfo): string => `${pair.agentLabel} \u00b7 ${pair.modelLabel}`;

/** A combination by its labels, or by its ids when the catalog no longer has it. */
function pairName(pairs: ReadonlyArray<PairInfo>, pair: RoutePair): string {
  const known = pairs.find((candidate) => candidate.agentId === pair.agentId && candidate.modelId === pair.modelId);
  return known === undefined ? `${pair.agentId} \u00b7 ${pair.modelId}` : pairText(known);
}

const modelName = (pairs: ReadonlyArray<PairInfo>, modelId: string): string => pairs.find((pair) => pair.modelId === modelId)?.modelLabel ?? modelId;

/**
 * What an attempt names. The API says which agent since a fallback may change it; an answer
 * from before that names only the model.
 */
export function attemptName(pairs: ReadonlyArray<PairInfo>, attempt: { modelId: string; agentId?: string }): string {
  return attempt.agentId === undefined ? modelName(pairs, attempt.modelId) : pairName(pairs, { agentId: attempt.agentId, modelId: attempt.modelId });
}

function agentName(pairs: ReadonlyArray<PairInfo>, agentId: string): string {
  return pairs.find((pair) => pair.agentId === agentId)?.agentLabel ?? agentId;
}

interface SectionProps {
  view: RoutingView;
  onChanged: (view: RoutingView) => void;
}

function AvailabilitySection({ view, onChanged, catalog }: SectionProps & { catalog: CatalogView }) {
  const describe = useAdminFailure();
  const [resetting, setResetting] = useState<string | null>(null);
  const [message, setMessage] = useState<Message | null>(null);

  const reset = (key: string, label: string): void => {
    setResetting(key);
    setMessage(null);
    resetAvailability(key)
      .then(() => getRouting())
      .then(
        (next) => {
          onChanged(next);
          setMessage({ text: `${label} is tried again from the next turn.`, error: false });
        },
        (failure: unknown) => {
          setMessage({ text: `${label} was not reset. ${describe(failure)}`, error: true });
        },
      )
      .finally(() => {
        setResetting(null);
      });
  };

  return (
    <Section
      description="A model whose provider answers with an outage several times in a row is set aside for a while, so turns stop waiting on it. This is what the application has seen, not the provider's own status. It is kept in Redis, so it survives a restart of the API."
      title="Model availability"
    >
      <DataTable label="Model availability">
        <thead>
          <tr>
            <th className={TH} scope="col">
              Model
            </th>
            <th className={TH} scope="col">
              Provider
            </th>
            <th className={TH} scope="col">
              State
            </th>
            <th className={cn(TH, NUM)} scope="col">
              Outage answers in a row
            </th>
            <th className={TH} scope="col">
              Action
            </th>
          </tr>
        </thead>
        <tbody>
          {view.availability.length === 0 && <EmptyRow columns={5}>No models.</EmptyRow>}
          {view.availability.map((entry) => {
            const cut = entry.key.indexOf('/');
            const providerId = entry.key.slice(0, cut);
            const modelId = entry.key.slice(cut + 1);
            const label = modelName(view.pairs, modelId);
            return (
              <tr key={entry.key}>
                <th className={cn(TD, 'font-semibold text-heading')} scope="row">
                  {label}
                </th>
                <td className={TD}>{catalog.providers.find((provider) => provider.id === providerId)?.label ?? providerId}</td>
                <td className={TD}>
                  <Tag className={entry.state === 'closed' ? '' : 'border-warning text-warning'}>{availabilityText(entry)}</Tag>
                </td>
                <td className={cn(TD, NUM)}>{formatCount(entry.failures)}</td>
                <td className={TD}>
                  <Button
                    disabled={entry.state === 'closed' || resetting !== null}
                    onClick={() => {
                      reset(entry.key, label);
                    }}
                    size="sm"
                    variant="outline"
                  >
                    {resetting === entry.key ? 'Resetting...' : 'Reset'}
                    <span className="sr-only"> {label}</span>
                  </Button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </DataTable>
      <Outcome className="mt-2" message={message} />
      <BreakerForm onChanged={onChanged} view={view} />
    </Section>
  );
}

function BreakerForm({ view, onChanged }: SectionProps) {
  const describe = useAdminFailure();
  const [threshold, setThreshold] = useState(String(view.breaker.failureThreshold));
  const [cooldown, setCooldown] = useState(String(view.breaker.cooldownSeconds));
  const [problems, setProblems] = useState<Partial<Record<keyof Breaker, string>>>({});
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const { formRef, focusInvalid } = useFocusInvalid();

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (saving) return;
    setMessage(null);
    const failureThreshold = wholeNumber(threshold);
    const cooldownSeconds = wholeNumber(cooldown);
    const found: Partial<Record<keyof Breaker, string>> = {};
    if (failureThreshold === undefined || failureThreshold < 1 || failureThreshold > 10) found.failureThreshold = 'Enter a whole number from 1 to 10.';
    if (cooldownSeconds === undefined || cooldownSeconds < 5 || cooldownSeconds > 3600) found.cooldownSeconds = 'Enter a whole number from 5 to 3600.';
    setProblems(found);
    if (failureThreshold === undefined || cooldownSeconds === undefined || Object.keys(found).length > 0) {
      setMessage({ text: 'Nothing was saved. Check the marked fields.', error: true });
      focusInvalid();
      return;
    }
    setSaving(true);
    setBreaker({ failureThreshold, cooldownSeconds })
      .then(
        (next) => {
          onChanged(next);
          setThreshold(String(next.breaker.failureThreshold));
          setCooldown(String(next.breaker.cooldownSeconds));
          setMessage({ text: 'The availability settings were saved.', error: false });
        },
        (failure: unknown) => {
          setMessage({ text: `Nothing was saved. ${describe(failure)}`, error: true });
        },
      )
      .finally(() => {
        setSaving(false);
      });
  };

  return (
    <form className="mt-4 grid gap-4" noValidate onSubmit={submit} ref={formRef}>
      <div className="grid gap-4 md:grid-cols-2">
        <TextField
          error={problems.failureThreshold}
          hint="From 1 to 10."
          inputMode="numeric"
          label="Outage answers in a row before a model is set aside"
          onChange={setThreshold}
          value={threshold}
        />
        <TextField
          error={problems.cooldownSeconds}
          hint="From 5 to 3600. After this time one request is let through to see whether the model answers again."
          inputMode="numeric"
          label="Seconds before it is tried again"
          onChange={setCooldown}
          value={cooldown}
        />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button disabled={saving} type="submit">
          {saving ? 'Saving...' : 'Save availability settings'}
        </Button>
        <Outcome message={message} />
      </div>
    </form>
  );
}

interface OperationSectionProps extends SectionProps {
  operation: RoutingView['operations'][number];
  prompts: PromptList;
  catalog: CatalogView;
}

function OperationSection({ view, onChanged, operation, prompts, catalog }: OperationSectionProps) {
  const describe = useAdminFailure();
  const switchId = useId();
  const { bounds, capabilities, pairs } = view;
  const [form, setForm] = useState<RouteForm>(() => toRouteForm(view.routes[operation.id]));
  const [problems, setProblems] = useState<Partial<Record<RouteField, string>>>({});
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const { formRef, focusInvalid } = useFocusInvalid();

  const change = (patch: Partial<RouteForm>, ...fields: RouteField[]): void => {
    setForm((current) => ({ ...current, ...patch }));
    if (fields.length > 0) setProblems((current) => Object.fromEntries(Object.entries(current).filter(([name]) => !fields.includes(name as RouteField))));
  };

  const agentIds = Object.keys(capabilities);
  const agentOptions = agentIds.map((id) => ({ value: id, label: agentName(pairs, id) }));
  const providerOptions = catalog.providers.map((provider) => ({ value: provider.id, label: provider.label }));
  const providerLabel = (id: string): string => catalog.providers.find((provider) => provider.id === id)?.label ?? id;
  const isAllowed = (pair: PairInfo): boolean => form.allowedAgents.includes(pair.agentId) && form.allowedProviders.includes(pair.providerId);
  const pairOption = (pair: PairInfo) => ({
    value: pairKey(pair),
    label: `${pairText(pair)}${pair.enabled ? '' : ' (switched off)'}${pair.configured ? '' : ' (provider not configured)'}${isAllowed(pair) ? '' : ' (not allowed above)'}`,
    disabled: !isAllowed(pair),
  });
  const inFallbacks = (pair: RoutePair): boolean => form.fallbacks.some((entry) => entry.agentId === pair.agentId && entry.modelId === pair.modelId);
  const addable = pairs.filter((pair) => !inFallbacks(pair));
  const fallbacksFull = form.fallbacks.length >= bounds.maxFallbacks;

  const efforts = [...new Set(agentIds.flatMap((id) => capabilities[id]?.efforts ?? []))];
  const effortOptions = [
    { value: AGENT_DEFAULT, label: 'Agent default' },
    ...[...new Set(form.effort === AGENT_DEFAULT ? efforts : [...efforts, form.effort])].map((effort) => ({ value: effort, label: effort })),
  ];
  const promptOptions = [
    { value: ACTIVE_VERSION, label: prompts.activeVersion === null ? 'The active one (now: no added instructions)' : `The active one (now: version ${prompts.activeVersion})` },
    ...prompts.versions.map((version) => ({
      value: String(version.version),
      label: `Version ${version.version}${version.note === '' ? '' : `: ${version.note.length > 40 ? `${version.note.slice(0, 40)}...` : version.note}`}`,
    })),
  ];
  if (!promptOptions.some((option) => option.value === form.promptVersion)) {
    promptOptions.push({ value: form.promptVersion, label: `Version ${form.promptVersion} (no longer stored)` });
  }

  const typed = (text: string): number | null => (text.trim() === '' ? null : Number(text));
  const conflicts = unsupportedBy(capabilities, form.allowedAgents, {
    effort: form.effort === AGENT_DEFAULT ? null : form.effort,
    maxOutputTokens: typed(form.maxOutputTokens),
    providerRetries: typed(form.providerRetries),
  });
  const conflictText = (setting: RoutedSetting, remedy: string): string | undefined => {
    const names = conflicts[setting].map((id) => agentName(pairs, id));
    if (names.length === 0) return undefined;
    return `${listInWords(names)} cannot pass this on. Untick ${names.length === 1 ? (names[0] ?? '') : 'them'} above or ${remedy}.`;
  };
  const supportedBy = (supports: (agent: AgentCapabilities) => boolean): string => {
    const names = agentIds.filter((id) => {
      const agent = capabilities[id];
      return agent !== undefined && supports(agent);
    });
    return `Supported by: ${names.length === 0 ? 'no agent' : names.map((id) => agentName(pairs, id)).join(', ')}.`;
  };
  const blocked = conflicts.effort.length + conflicts.maxOutputTokens.length + conflicts.providerRetries.length > 0;
  const effortConflict = conflictText('effort', 'choose Agent default');

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (saving || blocked) return;
    setMessage(null);
    const read = readRouteForm(form, view);
    setProblems(read.problems);
    if (Object.keys(read.problems).length > 0) {
      setMessage({ text: 'Nothing was saved. Check the marked fields.', error: true });
      focusInvalid();
      return;
    }
    setSaving(true);
    setRoute(operation.id, read.route)
      .then(
        (next) => {
          onChanged(next);
          setForm(toRouteForm(next.routes[operation.id]));
          setMessage({ text: `The route for ${operation.label} was saved. It applies to turns that start from now on.`, error: false });
        },
        (failure: unknown) => {
          setMessage({ text: `Nothing was saved. ${describe(failure)}`, error: true });
        },
      )
      .finally(() => {
        setSaving(false);
      });
  };

  return (
    <Section description={operation.description} title={operation.label}>
      <form className="grid gap-5" noValidate onSubmit={submit} ref={formRef}>
        <div className="flex flex-wrap items-center gap-2">
          <Switch
            checked={form.enabled}
            id={switchId}
            onCheckedChange={(checked) => {
              change({ enabled: checked });
            }}
          />
          <label className="font-semibold text-sm" htmlFor={switchId}>
            Turns of this kind may start
          </label>
          <span className="text-muted-foreground text-xs">{form.enabled ? 'On' : 'Off: no new turn of this kind starts. Running turns are not changed.'}</span>
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          <CheckGroup
            error={problems.allowedAgents}
            legend="Allowed agents"
            onChange={(allowedAgents) => {
              change({ allowedAgents }, 'allowedAgents', 'primary', 'fallbacks');
            }}
            options={agentOptions}
            selected={form.allowedAgents}
          />
          <CheckGroup
            error={problems.allowedProviders}
            legend="Allowed providers"
            onChange={(allowedProviders) => {
              change({ allowedProviders: allowedProviders as ProviderId[] }, 'allowedProviders', 'primary', 'fallbacks');
            }}
            options={providerOptions}
            selected={form.allowedProviders}
          />
        </div>

        <div className="grid min-w-0 gap-1">
          <h3 className="font-semibold text-sm">What each agent can pass on to its provider</h3>
          <ul aria-label={`Settings each agent supports, for ${operation.label}`} className="grid gap-0.5 text-muted-foreground text-sm">
            {agentOptions.map((agent) => (
              <li key={agent.value}>
                <span className="font-semibold text-foreground">{agent.label}</span>: {capabilityHint(capabilities[agent.value])}
                {form.allowedAgents.includes(agent.value) ? '' : ' (not allowed above)'}
              </li>
            ))}
          </ul>
        </div>

        <div className="grid min-w-0 gap-1.5 md:max-w-xl">
          <PickField
            label="Starts with"
            onChange={(primary) => {
              change({ primary }, 'primary');
            }}
            error={problems.primary}
            options={[{ value: FIRST_OFFERED, label: 'First one offered' }, ...pairs.map(pairOption)]}
            value={form.primary}
          />
          <FieldNote>What a new chat is set to until the user picks another agent or model.</FieldNote>
        </div>

        <div className="grid min-w-0 gap-2">
          <h3 className="font-semibold text-sm">Fallback order</h3>
          {form.fallbacks.length === 0 ? (
            <p className="text-muted-foreground text-sm">No fallback. A turn whose model cannot be used does not start.</p>
          ) : (
            // The error is about the entries, and "Add a fallback" below is disabled when the list is full: the list carries it.
            <ol
              aria-describedby={problems.fallbacks === undefined ? undefined : `${switchId}-fallbacks-error`}
              aria-label={`Fallback order for ${operation.label}`}
              className="grid gap-2"
              data-invalid={problems.fallbacks === undefined ? undefined : 'true'}
            >
              {form.fallbacks.map((entry, index) => {
                const name = pairName(pairs, entry);
                const providerId = pairs.find((pair) => pair.agentId === entry.agentId && pair.modelId === entry.modelId)?.providerId;
                const move = (delta: number): void => {
                  change({ fallbacks: moveFallback(form.fallbacks, index, delta) });
                };
                return (
                  <li className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg border px-3 py-2" key={pairKey(entry)}>
                    <span className="min-w-0 flex-1 basis-48 break-words text-foreground text-sm">
                      <span className="text-muted-foreground tabular-nums">{index + 1}.</span> {name}
                      {providerId !== undefined && <span className="text-muted-foreground"> ({providerLabel(providerId)})</span>}
                    </span>
                    <Button
                      disabled={index === 0}
                      onClick={() => {
                        move(-1);
                      }}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      Move up<span className="sr-only"> {name}</span>
                    </Button>
                    <Button
                      disabled={index === form.fallbacks.length - 1}
                      onClick={() => {
                        move(1);
                      }}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      Move down<span className="sr-only"> {name}</span>
                    </Button>
                    <Button
                      onClick={() => {
                        change({ fallbacks: form.fallbacks.filter((_, position) => position !== index) }, 'fallbacks');
                      }}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      Remove<span className="sr-only"> {name}</span>
                    </Button>
                  </li>
                );
              })}
            </ol>
          )}
          {problems.fallbacks !== undefined && (
            <FieldNote error id={`${switchId}-fallbacks-error`}>
              {problems.fallbacks}
            </FieldNote>
          )}
          <PickField
            className="md:max-w-xl"
            disabled={fallbacksFull || addable.length === 0}
            label="Add a fallback"
            onChange={(key) => {
              const pair = pairFromKey(key);
              if (pair !== undefined && !fallbacksFull && !inFallbacks(pair)) change({ fallbacks: [...form.fallbacks, pair] }, 'fallbacks');
            }}
            options={addable.map(pairOption)}
            placeholder={fallbacksFull ? `The list is full (${bounds.maxFallbacks})` : 'Choose an agent and model to add'}
            value=""
          />
          <FieldNote>
            Any agent and model allowed above, on any provider, tried in this order after the one the chat names. At most {bounds.maxFallbacks} entries.
          </FieldNote>
          <p className="max-w-3xl text-muted-foreground text-sm" data-slot="fallback-behaviour">
            {FALLBACK_BEHAVIOUR}
          </p>
          <div className="grid gap-4 md:grid-cols-2">
            <TextField
              error={problems.maxFallbacks}
              hint={`From 0 to ${bounds.maxFallbacks}. 0: a turn never moves on to another agent or model.`}
              inputMode="numeric"
              label="Models a turn may move on to"
              onChange={(maxFallbacks) => {
                change({ maxFallbacks }, 'maxFallbacks');
              }}
              value={form.maxFallbacks}
            />
            <TextField
              error={problems.maxRetries}
              hint={`From 0 to ${bounds.maxRetries}. Only before the turn has produced anything.`}
              inputMode="numeric"
              label="Tries of the same model after an outage answer"
              onChange={(maxRetries) => {
                change({ maxRetries }, 'maxRetries');
              }}
              value={form.maxRetries}
            />
          </div>
        </div>

        <div className="grid gap-4 md:grid-cols-3">
          <div className="grid min-w-0 content-start gap-1.5">
            <PickField
              label="Effort"
              onChange={(effort) => {
                change({ effort });
              }}
              error={effortConflict}
              options={effortOptions}
              value={form.effort}
            />
            <FieldNote>{supportedBy((agent) => (form.effort === AGENT_DEFAULT ? agent.efforts.length > 0 : agent.efforts.includes(form.effort)))}</FieldNote>
          </div>
          <TextField
            error={conflictText('maxOutputTokens', 'clear this field') ?? problems.maxOutputTokens}
            hint={`${supportedBy((agent) => agent.maxOutputTokens)} Empty: the agent's default. From ${bounds.outputTokens.min} to ${bounds.outputTokens.max}.`}
            inputMode="numeric"
            label="Largest answer, in tokens"
            onChange={(maxOutputTokens) => {
              change({ maxOutputTokens }, 'maxOutputTokens');
            }}
            value={form.maxOutputTokens}
          />
          <TextField
            error={conflictText('providerRetries', 'clear this field') ?? problems.providerRetries}
            hint={`${supportedBy((agent) => agent.providerRetries)} Empty: the agent's default. From 0 to 10.`}
            inputMode="numeric"
            label="Requests the agent repeats by itself"
            onChange={(providerRetries) => {
              change({ providerRetries }, 'providerRetries');
            }}
            value={form.providerRetries}
          />
        </div>

        <div className="grid gap-4 md:grid-cols-3">
          <TextField
            error={problems.timeoutSeconds}
            hint={`Empty: the limit from Limits & Security, now ${bounds.maxTurnSeconds} seconds (${formatSeconds(bounds.maxTurnSeconds)}). From 10 to ${bounds.maxTurnSeconds}.`}
            inputMode="numeric"
            label="Longest turn, in seconds"
            onChange={(timeoutSeconds) => {
              change({ timeoutSeconds }, 'timeoutSeconds');
            }}
            value={form.timeoutSeconds}
          />
          <TextField
            error={problems.budget}
            hint="Empty: none, only the provider spending limits apply. Counted by reservation accounting, over all time."
            inputMode="decimal"
            label="Budget for this operation, USD"
            onChange={(budget) => {
              change({ budget }, 'budget');
            }}
            value={form.budget}
          />
          <PickField
            label="Instructions version"
            onChange={(promptVersion) => {
              change({ promptVersion });
            }}
            options={promptOptions}
            value={form.promptVersion}
          />
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <Button disabled={saving || blocked} type="submit">
            {saving ? 'Saving...' : 'Save route'}
            <span className="sr-only"> for {operation.label}</span>
          </Button>
          {blocked && <p className="text-muted-foreground text-sm">Saving is off until the marked settings fit the allowed agents.</p>}
          <Outcome message={message} />
        </div>
      </form>
    </Section>
  );
}

const orDefault = (value: string | number | null): string => (value === null ? 'Agent default' : String(value));

function PreviewSection({ view }: { view: RoutingView }) {
  const describe = useAdminFailure();
  const { pairs } = view;
  const [operation, setOperation] = useState<OperationId>(view.operations[0]?.id ?? 'chat');
  const [pair, setPair] = useState(() => {
    const first = pairs.find((candidate) => candidate.enabled && candidate.configured) ?? pairs[0];
    return first === undefined ? '' : pairKey(first);
  });
  const [profile, setProfile] = useState(NO_PROFILE);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<RoutePreview | null>(null);

  const selected = pairFromKey(pair);
  const show = (): void => {
    if (selected === undefined || pending) return;
    setPending(true);
    setError(null);
    previewRoute({ operation, ...selected, profileId: PROFILE_IDS.find((id) => id === profile) ?? null })
      .then(setPreview, (failure: unknown) => {
        setPreview(null);
        setError(describe(failure));
      })
      .finally(() => {
        setPending(false);
      });
  };
  const forget = (): void => {
    setPreview(null);
    setError(null);
  };

  return (
    <Section description="Shows what a turn would run on right now, with the routes as they are saved. Nothing is started and no model is asked." title="Try a route">
      <div className="grid gap-3 md:grid-cols-3">
        <PickField
          label="Operation"
          onChange={(next) => {
            setOperation(view.operations.find((candidate) => candidate.id === next)?.id ?? operation);
            forget();
          }}
          options={view.operations.map((candidate) => ({ value: candidate.id, label: candidate.label }))}
          value={operation}
        />
        <PickField
          label="Agent and model"
          onChange={(next) => {
            setPair(next);
            forget();
          }}
          options={pairs.map((candidate) => ({ value: pairKey(candidate), label: pairText(candidate) }))}
          value={pair}
        />
        <PickField
          label="Profile (optional)"
          onChange={(next) => {
            setProfile(next);
            forget();
          }}
          options={[{ value: NO_PROFILE, label: 'No profile' }, ...PROFILE_IDS.map((id: ProfileId) => ({ value: id, label: PROFILE_LABELS[id] }))]}
          value={profile}
        />
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Button disabled={pending || selected === undefined} onClick={show}>
          {pending ? 'Checking...' : 'Show what would run'}
        </Button>
        {error !== null && (
          <p className="text-destructive text-sm" role="alert">
            {error}
          </p>
        )}
      </div>
      <div aria-live="polite" className="mt-3 min-w-0" data-slot="route-preview">
        {preview !== null && (
          <>
            <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
              {(
                [
                  ['Requested', pairName(pairs, preview.requested)],
                  ['Would run on', preview.effective === null ? 'No model can take the turn right now' : pairName(pairs, preview.effective)],
                  ['Effort', orDefault(preview.settings.effort)],
                  ['Largest answer, in tokens', orDefault(preview.settings.maxOutputTokens)],
                  ['Requests the agent repeats by itself', orDefault(preview.settings.providerRetries)],
                  ['Longest turn', `${preview.settings.timeoutSeconds} seconds`],
                  ['Instructions version', preview.settings.promptVersion === null ? 'None added' : `Version ${preview.settings.promptVersion}`],
                ] as const
              ).map(([term, value]) => (
                <div className="flex min-w-0 flex-wrap justify-between gap-x-3 border-b py-1.5" key={term}>
                  <dt className="text-muted-foreground">{term}</dt>
                  <dd className="font-semibold text-foreground">{value}</dd>
                </div>
              ))}
            </dl>
            <h3 className="mt-3 font-semibold text-sm">Agents and models considered, in order</h3>
            {preview.attempts.length === 0 ? (
              <p className="text-muted-foreground text-sm">None.</p>
            ) : (
              <ol className="mt-1 grid list-decimal gap-1 pl-5 text-foreground text-sm">
                {preview.attempts.map((attempt, index) => (
                  <li key={`${attempt.modelId}-${index}`}>
                    {attemptName(pairs, attempt)}: {attempt.result === 'used' ? 'would be used' : attempt.result === 'failed' ? 'failed' : 'passed over'}
                    {attempt.reason === null ? '' : `, ${attemptReasonText(attempt.reason)}`}
                  </li>
                ))}
              </ol>
            )}
          </>
        )}
      </div>
    </Section>
  );
}
