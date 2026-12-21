import { useEffect } from 'react';
import { type AvailabilityView, getRouting, type RoutingView } from '@/api/admin';
import { getProviders, type ProvidersView } from '@/api/providers';
import { formatCount, formatDateTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import { DataTable, NUM, ResourceView, Section, TD, TH, useRefreshable } from './parts';
import { credentialInUseText, credentialProblemText, providerStateText, testResultText } from './ProvidersScreen';
import { availabilityText, listInWords } from './RoutingScreen';

interface Health {
  providers: ProvidersView;
  routing: RoutingView;
}

const BREAKERS: Readonly<Record<AvailabilityView['state'], string>> = { closed: 'Closed', open: 'Open', half_open: 'Half-open' };

export interface ModelHealth {
  key: string;
  modelLabel: string;
  providerId: string;
  /** "Closed", "Open" or "Half-open", then what that means for the next request. */
  breaker: string;
  /** False when the model's provider is disabled, removed or has no credential: a closed breaker then means nothing. */
  usable: boolean;
  failures: number;
  /** The agents the model is offered with, in words, or that it is switched off. */
  offered: string;
}

/** One row per model, from the routing view: the breaker as the API reports it and who may use the model. */
export function modelHealth(routing: Pick<RoutingView, 'pairs' | 'availability'>, now?: Date): ModelHealth[] {
  return routing.availability.map((entry) => {
    const pairs = routing.pairs.filter((pair) => `${pair.providerId}/${pair.modelId}` === entry.key);
    const on = pairs.filter((pair) => pair.enabled).map((pair) => pair.agentLabel);
    const usable = pairs.some((pair) => pair.configured);
    const cut = entry.key.indexOf('/');
    return {
      key: entry.key,
      modelLabel: pairs[0]?.modelLabel ?? entry.key.slice(cut + 1),
      providerId: pairs[0]?.providerId ?? entry.key.slice(0, Math.max(0, cut)),
      // "Available" would be wrong for a model whose provider cannot be used.
      breaker: `${BREAKERS[entry.state]}: ${!usable && entry.state === 'closed' ? 'no outage seen' : availabilityText(entry, now)}`,
      usable,
      failures: entry.failures,
      offered: !usable
        ? 'Not usable: its provider is disabled or has no credential'
        : on.length === 0
          ? 'Switched off'
          : `Offered with ${listInWords(on)}`,
    };
  });
}

/**
 * Whether each provider and model can be used right now, in one place. It reads what the
 * Providers and Model Routing screens already serve and changes nothing; changes are made there.
 */
export function HealthPanel({ tick }: { tick: number }) {
  const health = useRefreshable<Health>(async (signal) => {
    const [providers, routing] = await Promise.all([getProviders(signal), getRouting(signal)]);
    return { providers, routing };
  }, []);
  const { refresh } = health;
  useEffect(() => {
    if (tick > 0) refresh();
  }, [tick, refresh]);

  return (
    <Section
      description="Each provider's state and credential, and each model's circuit breaker as the API has seen it. Shown as of the last refresh; a connection is tested only when an administrator asks for it."
      title="Provider and model health"
    >
      <ResourceView name="The provider and model health" resource={health}>
        {({ providers, routing }) => (
          <div className="grid gap-3 xl:grid-cols-2">
            <DataTable label="Provider health">
              <thead>
                <tr>
                  <th className={TH} scope="col">
                    Provider
                  </th>
                  <th className={TH} scope="col">
                    State
                  </th>
                  <th className={TH} scope="col">
                    Credential in use
                  </th>
                  <th className={TH} scope="col">
                    Last connection test
                  </th>
                </tr>
              </thead>
              <tbody>
                {providers.providers.map((provider) => {
                  const problem = credentialProblemText(provider.credential.problem);
                  return (
                    <tr key={provider.id}>
                      <th className={cn(TD, 'font-semibold')} scope="row">
                        {provider.label}
                      </th>
                      <td className={TD}>{providerStateText(provider.state)}</td>
                      <td className={cn(TD, 'min-w-48 whitespace-normal')}>
                        {credentialInUseText(provider)}
                        {problem !== null && <span className="block text-destructive text-xs">{problem}</span>}
                      </td>
                      <td className={cn(TD, 'min-w-48 whitespace-normal')}>
                        {provider.lastTest === null ? (
                          <span className="text-muted-foreground">Never tested</span>
                        ) : (
                          <>
                            {testResultText(provider.lastTest.result)}
                            <span className="block text-muted-foreground text-xs">{formatDateTime(provider.lastTest.at)}</span>
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </DataTable>
            <DataTable label="Model health">
              <thead>
                <tr>
                  <th className={TH} scope="col">
                    Model
                  </th>
                  <th className={TH} scope="col">
                    Circuit breaker
                  </th>
                  <th className={cn(TH, NUM)} scope="col">
                    Outages seen
                  </th>
                  <th className={TH} scope="col">
                    In use
                  </th>
                </tr>
              </thead>
              <tbody>
                {modelHealth(routing, new Date()).map((model) => (
                  <tr key={model.key}>
                    <th className={cn(TD, 'font-semibold')} scope="row">
                      {model.modelLabel}
                      <span className="block font-normal text-muted-foreground text-xs">
                        {providers.providers.find((provider) => provider.id === model.providerId)?.label ?? model.providerId}
                      </span>
                    </th>
                    <td className={cn(TD, 'min-w-48 whitespace-normal')}>{model.breaker}</td>
                    <td className={cn(TD, NUM)}>{formatCount(model.failures)}</td>
                    <td className={cn(TD, 'min-w-48 whitespace-normal')}>{model.offered}</td>
                  </tr>
                ))}
              </tbody>
            </DataTable>
          </div>
        )}
      </ResourceView>
    </Section>
  );
}
