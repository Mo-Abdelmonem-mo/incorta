import { CircleAlertIcon, CircleCheckIcon } from 'lucide-react';
import { type SyntheticEvent, useId, useState } from 'react';
import { type AgentCapabilities, type CatalogView, getCatalog, getRouting, type Profile, setAccess, setProfile } from '@/api/admin';
import { describeError } from '@/api/errors';
import { PROFILE_IDS, PROFILE_LABELS, type ProfileId } from '@/api/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { formatUsd } from '@/lib/format';
import { useResource } from '@/lib/use-resource';
import { cn } from '@/lib/utils';
import { catalogPairs, pairFromKey, pairKey, pairLabel } from './catalog';
import { DataTable, FieldNote, NUM, PageHeader, PickField, ResourceView, Section, TD, TH, useAdminFailure } from './parts';
import { PromptsPanel } from './PromptsPanel';

/** Which agents may run which models, what they cost, the presets and the added instructions. */
export function AgentsScreen() {
  const catalog = useResource((signal) => getCatalog(signal), []);
  return (
    <>
      <PageHeader
        description="Which agent may run which model, what a model costs, the presets users pick from, and the instructions added to every turn."
        title="Agents & Models"
      />
      <ResourceView name="The catalog" resource={catalog}>
        {(data) => (
          <Tabs className="min-w-0 gap-4" defaultValue="models">
            <div className="max-w-full overflow-x-auto">
              <TabsList aria-label="Agents and models">
                <TabsTrigger value="models">Models</TabsTrigger>
                <TabsTrigger value="providers">Providers</TabsTrigger>
                <TabsTrigger value="profiles">Profiles</TabsTrigger>
                <TabsTrigger value="prompts">Prompts</TabsTrigger>
              </TabsList>
            </div>
            <TabsContent className="grid min-w-0 gap-4" value="models">
              <AccessSection catalog={data} onChanged={catalog.set} />
              <PricesSection catalog={data} />
            </TabsContent>
            <TabsContent className="grid min-w-0 gap-4" value="providers">
              <ProvidersSection catalog={data} />
            </TabsContent>
            <TabsContent className="grid min-w-0 gap-4" value="profiles">
              <ProfilesSection catalog={data} onChanged={catalog.set} />
            </TabsContent>
            <TabsContent className="grid min-w-0 gap-4" value="prompts">
              <PromptsPanel />
            </TabsContent>
          </Tabs>
        )}
      </ResourceView>
    </>
  );
}

interface CatalogSectionProps {
  catalog: CatalogView;
  onChanged: (catalog: CatalogView) => void;
}

function AccessSection({ catalog, onChanged }: CatalogSectionProps) {
  const describe = useAdminFailure();
  const [saving, setSaving] = useState<string | null>(null);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  const change = (agentId: string, modelId: string, enabled: boolean): void => {
    const label = pairLabel(catalog, { agentId, modelId });
    setSaving(pairKey({ agentId, modelId }));
    setMessage(null);
    setAccess(agentId, modelId, enabled)
      .then(
        (next) => {
          onChanged(next);
          setMessage({ text: enabled ? `${label} is offered again.` : `${label} is no longer offered.`, error: false });
        },
        (failure: unknown) => {
          setMessage({ text: `${label} was not changed. ${describe(failure)}`, error: true });
        },
      )
      .finally(() => {
        setSaving(null);
      });
  };

  return (
    <Section
      description="Switch a combination off to stop offering it: no new chat can use it and existing chats with it cannot start a turn. Turns that are already running are not affected."
      title="Access"
    >
      <DataTable label="Which agent may run which model">
        <thead>
          <tr>
            <th className={TH} scope="col">
              Model
            </th>
            <th className={TH} scope="col">
              Provider
            </th>
            {catalog.agents.map((agent) => (
              <th className={TH} key={agent.id} scope="col">
                {agent.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {catalog.models.map((model) => (
            <tr key={model.id}>
              <th className={cn(TD, 'font-semibold')} scope="row">
                {model.label}
              </th>
              <td className={TD}>{catalog.providers.find((provider) => provider.id === model.providerId)?.label ?? model.providerId}</td>
              {catalog.agents.map((agent) => {
                const access = model.agents.find((candidate) => candidate.agentId === agent.id);
                if (access === undefined) {
                  return (
                    <td className={cn(TD, 'text-muted-foreground')} key={agent.id}>
                      Not supported
                    </td>
                  );
                }
                return (
                  <td className={TD} key={agent.id}>
                    <span className="inline-flex items-center gap-2">
                      <Switch
                        aria-label={`${model.label} with ${agent.label}`}
                        checked={access.enabled}
                        disabled={saving !== null}
                        onCheckedChange={(checked) => {
                          change(agent.id, model.id, checked);
                        }}
                      />
                      <span aria-hidden className="w-6 text-muted-foreground text-xs">
                        {access.enabled ? 'On' : 'Off'}
                      </span>
                    </span>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </DataTable>
      <p aria-live="polite" className={cn('mt-2 min-h-5 text-sm', message?.error === true ? 'text-destructive' : 'text-muted-foreground')}>
        {message?.text}
      </p>
    </Section>
  );
}

function PricesSection({ catalog }: { catalog: CatalogView }) {
  // Prices are per million tokens, so a price in dollars is that many millionths per token.
  const price = (usdPerMillion: number): string => formatUsd(usdPerMillion * 1_000_000);
  return (
    <Section
      description={`US dollars per million tokens. Estimated costs are computed from reported tokens at these prices. Pricing version ${catalog.pricingVersion}. Prices are fixed in the application's catalog and cannot be changed here.`}
      title="Prices"
    >
      <DataTable label="Model prices">
        <thead>
          <tr>
            <th className={TH} scope="col">
              Model
            </th>
            <th className={cn(TH, NUM)} scope="col">
              Input
            </th>
            <th className={cn(TH, NUM)} scope="col">
              Output
            </th>
            <th className={cn(TH, NUM)} scope="col">
              Cache read
            </th>
            <th className={cn(TH, NUM)} scope="col">
              Cache write
            </th>
          </tr>
        </thead>
        <tbody>
          {catalog.models.map((model) => (
            <tr key={model.id}>
              <th className={cn(TD, 'font-semibold')} scope="row">
                {model.label}
              </th>
              <td className={cn(TD, NUM)}>{price(model.pricing.input)}</td>
              <td className={cn(TD, NUM)}>{price(model.pricing.output)}</td>
              <td className={cn(TD, NUM)}>{price(model.pricing.cacheRead)}</td>
              <td className={cn(TD, NUM)}>{price(model.pricing.cacheWrite)}</td>
            </tr>
          ))}
        </tbody>
      </DataTable>
    </Section>
  );
}

function ProvidersSection({ catalog }: { catalog: CatalogView }) {
  return (
    <Section
      description="A credential is named here by where it is kept; its value is never read out. Keys are stored, replaced and revoked under Providers &amp; API Keys. The broker rule is the only request a credential is attached to. It is fixed in code and cannot be changed here."
      title="Providers and credential references"
    >
      <DataTable label="Providers">
        <thead>
          <tr>
            <th className={TH} scope="col">
              Provider
            </th>
            <th className={TH} scope="col">
              Credential reference
            </th>
            <th className={TH} scope="col">
              Credential
            </th>
            <th className={TH} scope="col">
              Broker rule: host
            </th>
            <th className={TH} scope="col">
              Method
            </th>
            <th className={TH} scope="col">
              Path
            </th>
          </tr>
        </thead>
        <tbody>
          {catalog.providers.map((provider) => (
            <tr key={provider.id}>
              <th className={cn(TD, 'font-semibold')} scope="row">
                {provider.label}
              </th>
              <td className={cn(TD, 'font-mono text-xs')}>{provider.credentialReference}</td>
              <td className={TD}>
                {provider.credentialPresent ? (
                  <span className="inline-flex items-center gap-1 font-semibold text-success text-xs">
                    <CircleCheckIcon aria-hidden className="size-3.5" />
                    Present
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 font-semibold text-destructive text-xs">
                    <CircleAlertIcon aria-hidden className="size-3.5" />
                    Missing
                  </span>
                )}
              </td>
              <td className={cn(TD, 'font-mono text-xs')}>{provider.broker.host}</td>
              <td className={cn(TD, 'font-mono text-xs')}>{provider.broker.methods.join(', ')}</td>
              <td className={cn(TD, 'font-mono text-xs')}>{provider.broker.paths.join(', ')}</td>
            </tr>
          ))}
        </tbody>
      </DataTable>
      <p className="mt-2 text-muted-foreground text-sm">
        A missing credential is stored under Providers &amp; API Keys, or set in the host&rsquo;s configuration. Its models stay listed but cannot run.
      </p>
    </Section>
  );
}

function ProfilesSection({ catalog, onChanged }: CatalogSectionProps) {
  const describe = useAdminFailure();
  // What each agent's adapter can pass on. The pair selects work without it.
  const routing = useResource((signal) => getRouting(signal), []);
  const [saving, setSaving] = useState<ProfileId | null>(null);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const pairs = catalogPairs(catalog);
  const options = pairs.map((pair) => ({
    value: pairKey(pair),
    label: `${pairLabel(catalog, pair)}${pair.enabled ? '' : ' (switched off)'}${pair.configured ? '' : ' (provider not configured)'}`,
  }));
  const capabilities = routing.data?.capabilities;
  const tokenBounds = routing.data?.bounds.outputTokens;

  const save = (profileId: ProfileId, profile: Profile, done: string): void => {
    setSaving(profileId);
    setMessage(null);
    setProfile(profileId, profile)
      .then(
        (next) => {
          onChanged(next);
          setMessage({ text: done, error: false });
        },
        (failure: unknown) => {
          setMessage({ text: `${PROFILE_LABELS[profileId]} was not changed. ${describe(failure)}`, error: true });
        },
      )
      .finally(() => {
        setSaving(null);
      });
  };

  const changePair = (profileId: ProfileId, key: string): void => {
    const pair = pairFromKey(key);
    if (pair === undefined) return;
    const current = catalog.profiles[profileId];
    // A value the new agent cannot pass on is cleared with the change, not refused after it.
    const supported = capabilities?.[pair.agentId];
    const kept = keptProfileSettings(current, supported);
    const cleared = kept.effort !== current.effort || kept.maxOutputTokens !== current.maxOutputTokens;
    save(profileId, { ...pair, ...kept }, `${PROFILE_LABELS[profileId]} now uses ${pairLabel(catalog, pair)}.${cleared ? ' Settings that agent cannot pass on were cleared.' : ''}`);
  };

  return (
    <Section
      description="Shortcuts on the new-chat screen. Each one sets an agent and a model, and the effort and answer size its chats run with; a user can still pick any other combination that is offered. A profile whose combination is switched off or not configured is shown to users as unavailable."
      title="Profiles"
    >
      {routing.status === 'error' && (
        <p className="mb-3 text-destructive text-sm" role="alert">
          What each agent supports could not be read, so effort and answer size cannot be changed right now. {describeError(routing.error)}
        </p>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        {PROFILE_IDS.map((profileId) => {
          const profile = catalog.profiles[profileId];
          const current = pairs.find((pair) => pairKey(pair) === pairKey(profile));
          const label = PROFILE_LABELS[profileId];
          const agentLabel = catalog.agents.find((agent) => agent.id === profile.agentId)?.label ?? profile.agentId;
          const supported = capabilities?.[profile.agentId];
          const efforts = [...new Set([...(supported?.efforts ?? []), ...(profile.effort === null ? [] : [profile.effort])])];
          return (
            <div aria-label={`${label} profile`} className="grid min-w-0 content-start gap-3 rounded-lg border p-3" key={profileId} role="group">
              <div className="min-w-0">
                <PickField
                  disabled={saving !== null}
                  label={label}
                  onChange={(key) => {
                    changePair(profileId, key);
                  }}
                  options={options}
                  value={pairKey(profile)}
                />
                {current !== undefined && (!current.enabled || !current.configured) && (
                  <p className="mt-1 inline-flex items-center gap-1 text-warning text-xs">
                    <CircleAlertIcon aria-hidden className="size-3.5 shrink-0" />
                    {current.enabled ? 'Unavailable to users: its provider is not configured.' : 'Unavailable to users: this combination is switched off.'}
                  </p>
                )}
              </div>
              <div className="grid min-w-0 content-start gap-1.5">
                <PickField
                  disabled={saving !== null || supported === undefined || efforts.length === 0}
                  label="Effort"
                  onChange={(value) => {
                    const effort = value === AGENT_DEFAULT ? null : value;
                    save(profileId, { ...profile, effort }, effort === null ? `${label} now runs with the agent's default effort.` : `${label} now runs with ${effort} effort.`);
                  }}
                  options={[{ value: AGENT_DEFAULT, label: 'Agent default' }, ...efforts.map((effort) => ({ value: effort, label: effort }))]}
                  value={profile.effort ?? AGENT_DEFAULT}
                />
                {supported !== undefined && efforts.length === 0 && <p className="text-muted-foreground text-xs">Not supported by {agentLabel}</p>}
              </div>
              <ProfileTokens
                agentLabel={agentLabel}
                bounds={tokenBounds}
                disabled={saving !== null}
                key={`${pairKey(profile)}:${String(profile.maxOutputTokens)}`}
                label={label}
                onSave={(maxOutputTokens) => {
                  save(
                    profileId,
                    { ...profile, maxOutputTokens },
                    maxOutputTokens === null ? `${label} now uses the agent's default answer size.` : `${label} answers are now at most ${maxOutputTokens} tokens.`,
                  );
                }}
                saving={saving === profileId}
                supported={supported?.maxOutputTokens}
                value={profile.maxOutputTokens}
              />
            </div>
          );
        })}
      </div>
      <p aria-live="polite" className={cn('mt-2 min-h-5 text-sm', message?.error === true ? 'text-destructive' : 'text-muted-foreground')}>
        {message?.text}
      </p>
    </Section>
  );
}

const AGENT_DEFAULT = 'default';

/** The effort and answer size of a profile that an agent can pass on; the rest becomes the agent's default. */
export function keptProfileSettings(
  profile: Pick<Profile, 'effort' | 'maxOutputTokens'>,
  supported: AgentCapabilities | undefined,
): Pick<Profile, 'effort' | 'maxOutputTokens'> {
  // Without the capabilities nothing is known to be unsupported; the API decides.
  if (supported === undefined) return { effort: profile.effort, maxOutputTokens: profile.maxOutputTokens };
  return {
    effort: profile.effort !== null && supported.efforts.includes(profile.effort) ? profile.effort : null,
    maxOutputTokens: supported.maxOutputTokens ? profile.maxOutputTokens : null,
  };
}

interface ProfileTokensProps {
  label: string;
  agentLabel: string;
  value: number | null;
  /** Undefined while what the agent supports is not known. */
  supported: boolean | undefined;
  bounds: { min: number; max: number } | undefined;
  disabled: boolean;
  saving: boolean;
  onSave: (value: number | null) => void;
}

/** The answer size of one profile. It is saved with its own button, since a number is typed in steps. */
function ProfileTokens({ label, agentLabel, value, supported, bounds, disabled, saving, onSave }: ProfileTokensProps) {
  const id = useId();
  const [text, setText] = useState(value === null ? '' : String(value));
  const [error, setError] = useState<string | null>(null);
  const off = supported !== true;

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (disabled || off) return;
    const typed = text.trim();
    const parsed = /^\d{1,9}$/.test(typed) ? Number(typed) : undefined;
    if (typed !== '' && (parsed === undefined || (bounds !== undefined && (parsed < bounds.min || parsed > bounds.max)))) {
      setError(bounds === undefined ? 'Enter a whole number, or leave it empty.' : `Enter a whole number from ${bounds.min} to ${bounds.max}, or leave it empty.`);
      return;
    }
    setError(null);
    onSave(parsed ?? null);
  };

  return (
    <form className="grid min-w-0 content-start gap-1.5" noValidate onSubmit={submit}>
      <label className="font-semibold text-sm" htmlFor={id}>
        Largest answer, in tokens
      </label>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Input
          aria-describedby={error === null ? `${id}-hint` : `${id}-error ${id}-hint`}
          aria-invalid={error !== null}
          autoComplete="off"
          className="min-w-0 flex-1 basis-32 bg-paper tabular-nums"
          disabled={disabled || off}
          id={id}
          inputMode="numeric"
          onChange={(event) => {
            setText(event.target.value);
            setError(null);
          }}
          value={text}
        />
        <Button disabled={disabled || off} size="sm" type="submit" variant="outline">
          {saving ? 'Saving...' : 'Save'}
          <span className="sr-only"> largest answer of {label}</span>
        </Button>
      </div>
      {error !== null && (
        <FieldNote error id={`${id}-error`}>
          {error}
        </FieldNote>
      )}
      <FieldNote id={`${id}-hint`}>
        {supported === false
          ? `Not supported by ${agentLabel}`
          : supported === undefined
            ? 'Not available until what the agent supports is known.'
            : `Empty: the agent's default.${bounds === undefined ? '' : ` From ${bounds.min} to ${bounds.max}.`}`}
      </FieldNote>
    </form>
  );
}
