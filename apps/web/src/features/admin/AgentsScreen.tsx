import { CircleAlertIcon, CircleCheckIcon } from 'lucide-react';
import { useState } from 'react';
import { type CatalogView, getCatalog, setAccess, setProfile } from '@/api/admin';
import { PROFILE_IDS, PROFILE_LABELS, type ProfileId } from '@/api/types';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { formatUsd } from '@/lib/format';
import { useResource } from '@/lib/use-resource';
import { cn } from '@/lib/utils';
import { catalogPairs, pairFromKey, pairKey, pairLabel } from './catalog';
import { DataTable, NUM, PageHeader, PickField, ResourceView, Section, TD, TH, useAdminFailure } from './parts';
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
      description="A credential is named here by the host variable that holds it; its value is never read out. The broker rule is the only request a credential is attached to. It is fixed in code and cannot be changed here."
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
        A missing credential is set in the host&rsquo;s configuration, followed by a restart of the API. Its models stay listed but cannot run.
      </p>
    </Section>
  );
}

function ProfilesSection({ catalog, onChanged }: CatalogSectionProps) {
  const describe = useAdminFailure();
  const [saving, setSaving] = useState<ProfileId | null>(null);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const pairs = catalogPairs(catalog);
  const options = pairs.map((pair) => ({
    value: pairKey(pair),
    label: `${pairLabel(catalog, pair)}${pair.enabled ? '' : ' (switched off)'}${pair.configured ? '' : ' (provider not configured)'}`,
  }));

  const change = (profileId: ProfileId, key: string): void => {
    const pair = pairFromKey(key);
    if (pair === undefined) return;
    setSaving(profileId);
    setMessage(null);
    setProfile(profileId, pair.agentId, pair.modelId)
      .then(
        (next) => {
          onChanged(next);
          setMessage({ text: `${PROFILE_LABELS[profileId]} now uses ${pairLabel(catalog, pair)}.`, error: false });
        },
        (failure: unknown) => {
          setMessage({ text: `${PROFILE_LABELS[profileId]} was not changed. ${describe(failure)}`, error: true });
        },
      )
      .finally(() => {
        setSaving(null);
      });
  };

  return (
    <Section
      description="Shortcuts on the new-chat screen. Each one sets an agent and a model; a user can still pick any other combination that is offered. A profile whose combination is switched off or not configured is shown to users as unavailable."
      title="Profiles"
    >
      <div className="grid gap-3 sm:grid-cols-2">
        {PROFILE_IDS.map((profileId) => {
          const current = pairs.find((pair) => pairKey(pair) === pairKey(catalog.profiles[profileId]));
          return (
            <div className="min-w-0" key={profileId}>
              <PickField
                disabled={saving !== null}
                label={PROFILE_LABELS[profileId]}
                onChange={(key) => {
                  change(profileId, key);
                }}
                options={options}
                value={pairKey(catalog.profiles[profileId])}
              />
              {current !== undefined && (!current.enabled || !current.configured) && (
                <p className="mt-1 inline-flex items-center gap-1 text-warning text-xs">
                  <CircleAlertIcon aria-hidden className="size-3.5 shrink-0" />
                  {current.enabled ? 'Unavailable to users: its provider is not configured.' : 'Unavailable to users: this combination is switched off.'}
                </p>
              )}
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
