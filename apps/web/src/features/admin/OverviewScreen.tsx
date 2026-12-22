import { CirclePauseIcon, OctagonXIcon, RefreshCwIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { type CatalogView, getCatalog, getOverview, type LatencyStats, type Overview, stopTurnAsAdmin, type TurnRecord } from '@/api/admin';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { PROFILE_LABELS, type ProfileId } from '@/api/types';
import { Button } from '@/components/ui/button';
import { formatCount, formatDateTime, formatDuration, formatUsd, MISSING } from '@/lib/format';
import { adminPath, isPlainClick, navigateTo } from '@/lib/router';
import { useResource } from '@/lib/use-resource';
import { cn } from '@/lib/utils';
import { pairLabel } from './catalog';
import { OperationsCharts } from './charts';
import { HealthPanel } from './HealthPanel';
import { DataTable, EmptyRow, NUM, PageHeader, PickField, ResourceView, Section, Tag, TD, TH, TurnStatusLabel, useAdminFailure, useRefreshable } from './parts';
import { SandboxesPanel } from './SandboxesPanel';
import { UsageByChat } from './UsageByChat';

const PERIODS = [
  { value: '1', label: 'Last day' },
  { value: '7', label: 'Last 7 days' },
  { value: '30', label: 'Last 30 days' },
];
/** Running turns change by themselves; the rest of the screen is refreshed with them. */
const REFRESH_MS = 10_000;

/** What ran, what it used and how long it took. Records about turns only: no message content. */
export function OverviewScreen() {
  const [days, setDays] = useState(7);
  const overview = useRefreshable((signal) => getOverview(days, signal), [days]);
  // Only for the names of agents and models. The screen works without it.
  const catalog = useResource((signal) => getCatalog(signal), []);
  const { refresh } = overview;
  // Counts presses of Refresh, for the sections that load their own data.
  const [tick, setTick] = useState(0);
  // What was last read stays on screen while another period loads, so the sections that do not
  // depend on the period (sandboxes, trends, usage by chat) keep their state.
  const [shown, setShown] = useState<Overview>();
  const latest = overview.data;
  useEffect(() => {
    if (latest !== undefined) setShown(latest);
  }, [latest]);
  const data = latest ?? shown;

  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden) refresh();
    }, REFRESH_MS);
    return () => {
      clearInterval(timer);
    };
  }, [refresh]);

  return (
    <>
      <PageHeader description="Usage, cost and speed of agent turns. These are records about turns; no message content is shown here." title="Overview">
        <PickField
          className="w-40"
          label="Period"
          labelHidden
          onChange={(value) => {
            setDays(Number(value));
          }}
          options={PERIODS}
          value={String(days)}
        />
        <Button
          onClick={() => {
            refresh();
            setTick((current) => current + 1);
          }}
          size="sm"
          variant="outline"
        >
          <RefreshCwIcon aria-hidden />
          Refresh
        </Button>
      </PageHeader>
      {data === undefined || overview.status === 'error' ? (
        <ResourceView name="The overview" resource={overview}>
          {() => null}
        </ResourceView>
      ) : (
        <div aria-busy={overview.status === 'loading'} className="grid min-w-0 gap-4">
          <OverviewBody catalog={catalog.data} data={data} onChanged={refresh} tick={tick} />
        </div>
      )}
    </>
  );
}

function OverviewBody({ data, catalog, onChanged, tick }: { data: Overview; catalog: CatalogView | undefined; onChanged: () => void; tick: number }) {
  const period = data.days === 1 ? 'the last day' : `the last ${data.days} days`;
  return (
    <>
      {data.paused && (
        <p className="flex flex-wrap items-center gap-2 rounded-2xl border border-warning bg-paper px-4 py-3 text-foreground text-sm" role="status">
          <CirclePauseIcon aria-hidden className="size-4 shrink-0 text-warning" />
          <span className="font-semibold text-warning">New turns are paused.</span>
          <span>No one can start a turn until an administrator resumes them.</span>
          <a
            className="font-semibold text-heading underline"
            href={adminPath('limits')}
            onClick={(event) => {
              if (!isPlainClick(event)) return;
              event.preventDefault();
              navigateTo(adminPath('limits'));
            }}
          >
            Open Limits &amp; Security
          </a>
        </p>
      )}

      <Section
        description="What each provider has been charged against its spending limit, over all time. Reservation accounting, not a provider invoice: it is this application's own count, and the provider's bill can differ."
        title="Provider budgets"
      >
        <DataTable label="Provider budgets">
          <thead>
            <tr>
              <th className={TH} scope="col">
                Provider
              </th>
              <th className={cn(TH, NUM)} scope="col">
                Charged against limit
              </th>
              <th className={cn(TH, NUM)} scope="col">
                Spending limit
              </th>
              <th className={cn(TH, NUM)} scope="col">
                Left
              </th>
            </tr>
          </thead>
          <tbody>
            {data.providers.map((provider) => (
              <tr key={provider.id}>
                <th className={cn(TD, 'font-semibold')} scope="row">
                  {provider.label}
                </th>
                <td className={cn(TD, NUM)}>{formatUsd(provider.chargedMicroUsd)}</td>
                <td className={cn(TD, NUM)}>{formatUsd(provider.limitMicroUsd)}</td>
                <td className={cn(TD, NUM)}>{formatUsd(Math.max(0, provider.limitMicroUsd - provider.chargedMicroUsd))}</td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      </Section>

      <HealthPanel tick={tick} />

      <Section description={`Turns started in ${period}.`} title="Turns and cost">
        <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-4">
          <Figure label="Turns" value={formatCount(data.totals.turns)} />
          <Figure label="Completed" value={formatCount(data.totals.completed)} />
          <Figure label="Failed or interrupted" value={formatCount(data.totals.failed)} />
          <Figure label="Stopped" value={formatCount(data.totals.cancelled)} />
        </dl>
        <h3 className="mt-5 font-bold text-heading text-sm">Three different money figures</h3>
        <p className="mt-0.5 max-w-3xl text-muted-foreground text-sm">They measure different things and are never added together.</p>
        <dl className="mt-3 grid gap-x-6 gap-y-3 lg:grid-cols-3">
          <Figure
            label="Estimated from reported tokens"
            note="Token counts the agents reported, at the price table. An estimate."
            value={formatUsd(data.totals.usageCostMicroUsd)}
          />
          <Figure
            label="Reported by the agent"
            note="The cost an agent itself reported, where it reports one."
            value={formatUsd(data.totals.reportedCostMicroUsd)}
          />
          <Figure
            label="Charged against limits (reservation accounting)"
            note="What counts against the spending limits: at least the reservation of every turn."
            value={formatUsd(data.totals.chargedMicroUsd)}
          />
        </dl>
        <h3 className="mt-5 font-bold text-heading text-sm">Tokens, as reported by the agent</h3>
        <dl className="mt-3 grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-4">
          <Figure label="Input" value={formatCount(data.totals.inputTokens)} />
          <Figure label="Output" value={formatCount(data.totals.outputTokens)} />
          <Figure label="Cache read" value={formatCount(data.totals.cacheReadTokens)} />
          <Figure label="Cache write" value={formatCount(data.totals.cacheWriteTokens)} />
        </dl>
      </Section>

      <OperationsCharts tick={tick} />

      <Section
        description={`Median (p50) and 95th percentile (p95) over turns started in ${period}. ${MISSING} means no turn has that measurement.`}
        title="Latency"
      >
        <LatencyTable latency={data.latency} />
      </Section>

      <Section description="Turns that are running or waiting for an answer, on every account." title="Active turns">
        <ActiveTurns catalog={catalog} onChanged={onChanged} turns={data.activeTurns} />
      </Section>

      <SandboxesPanel catalog={catalog} tick={tick} />

      <Section description={`Turns started in ${period}, by agent and model.`} title="By model">
        <DataTable label="Usage by model">
          <thead>
            <tr>
              <th className={TH} scope="col">
                Agent and model
              </th>
              <th className={cn(TH, NUM)} scope="col">
                Turns
              </th>
              <th className={cn(TH, NUM)} scope="col">
                Failed
              </th>
              <th className={cn(TH, NUM)} scope="col">
                Tokens in
              </th>
              <th className={cn(TH, NUM)} scope="col">
                Tokens out
              </th>
              <th className={cn(TH, NUM)} scope="col">
                Est. from tokens
              </th>
              <th className={cn(TH, NUM)} scope="col">
                Charged
              </th>
              <th className={cn(TH, NUM)} scope="col">
                First output p50
              </th>
              <th className={cn(TH, NUM)} scope="col">
                Active time p50
              </th>
            </tr>
          </thead>
          <tbody>
            {data.byModel.length === 0 && <EmptyRow columns={9}>No turn was started in this period.</EmptyRow>}
            {data.byModel.map((row) => (
              <tr key={`${row.agentId}/${row.modelId}/${row.providerId}`}>
                <th className={cn(TD, 'font-semibold')} scope="row">
                  {pairLabel(catalog, row)}
                </th>
                <td className={cn(TD, NUM)}>{formatCount(row.turns)}</td>
                <td className={cn(TD, NUM)}>{formatCount(row.failed)}</td>
                <td className={cn(TD, NUM)}>{formatCount(row.inputTokens)}</td>
                <td className={cn(TD, NUM)}>{formatCount(row.outputTokens)}</td>
                <td className={cn(TD, NUM)}>{formatUsd(row.usageCostMicroUsd)}</td>
                <td className={cn(TD, NUM)}>{formatUsd(row.chargedMicroUsd)}</td>
                <td className={cn(TD, NUM)}>{formatDuration(row.firstOutputP50)}</td>
                <td className={cn(TD, NUM)}>{formatDuration(row.activeP50)}</td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      </Section>

      <Section description="Days are in the server's time zone." title="By day">
        <DataTable label="Usage by day">
          <thead>
            <tr>
              <th className={TH} scope="col">
                Day
              </th>
              <th className={cn(TH, NUM)} scope="col">
                Turns
              </th>
              <th className={cn(TH, NUM)} scope="col">
                Est. from tokens
              </th>
              <th className={cn(TH, NUM)} scope="col">
                Charged
              </th>
            </tr>
          </thead>
          <tbody>
            {data.byDay.length === 0 && <EmptyRow columns={4}>No turn was started in this period.</EmptyRow>}
            {data.byDay.map((row) => (
              <tr key={row.day}>
                <th className={cn(TD, 'font-semibold')} scope="row">
                  {row.day}
                </th>
                <td className={cn(TD, NUM)}>{formatCount(row.turns)}</td>
                <td className={cn(TD, NUM)}>{formatUsd(row.usageCostMicroUsd)}</td>
                <td className={cn(TD, NUM)}>{formatUsd(row.chargedMicroUsd)}</td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      </Section>

      <UsageByChat catalog={catalog} tick={tick} />

      <Section description="The 50 most recent turns on every account, newest first." title="Recent turns">
        <TurnTable catalog={catalog} label="Recent turns" turns={data.recentTurns} />
      </Section>
    </>
  );
}

function Figure({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="min-w-0">
      <dt className="font-semibold text-muted-foreground text-xs">{label}</dt>
      <dd className="mt-0.5 font-bold text-heading text-xl tabular-nums">{value}</dd>
      {note !== undefined && <dd className="mt-0.5 text-muted-foreground text-xs">{note}</dd>}
    </div>
  );
}

function LatencyTable({ latency }: { latency: LatencyStats }) {
  const rows: ReadonlyArray<{ label: string; note: string; p50: number | null; p95: number | null | undefined }> = [
    { label: 'First output', note: 'From the start of a turn to its first visible output.', p50: latency.firstOutputP50, p95: latency.firstOutputP95 },
    { label: 'Sandbox cold start', note: 'Turns that had to create their sandbox.', p50: latency.sandboxColdP50, p95: latency.sandboxColdP95 },
    { label: 'Sandbox from the warm pool', note: 'Turns that took a sandbox created ahead of time.', p50: latency.sandboxPooledP50, p95: latency.sandboxPooledP95 },
    { label: 'Sandbox warm reattach', note: 'Turns that reattached to a running sandbox.', p50: latency.sandboxWarmP50, p95: undefined },
    { label: 'Active time', note: 'Running time without the time spent waiting for answers.', p50: latency.activeP50, p95: latency.activeP95 },
  ];
  return (
    <DataTable label="Latency">
      <thead>
        <tr>
          <th className={TH} scope="col">
            Measure
          </th>
          <th className={cn(TH, NUM)} scope="col">
            p50
          </th>
          <th className={cn(TH, NUM)} scope="col">
            p95
          </th>
          <th className={cn(TH, 'max-md:hidden')} scope="col">
            What it measures
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.label}>
            <th className={cn(TD, 'font-semibold')} scope="row">
              {row.label}
            </th>
            <td className={cn(TD, NUM)}>{formatDuration(row.p50)}</td>
            <td className={cn(TD, NUM)}>
              {row.p95 === undefined ? (
                <>
                  <span aria-hidden>{MISSING}</span>
                  <span className="sr-only">Not collected</span>
                </>
              ) : (
                formatDuration(row.p95)
              )}
            </td>
            <td className={cn(TD, 'whitespace-normal text-muted-foreground max-md:hidden')}>{row.note}</td>
          </tr>
        ))}
      </tbody>
    </DataTable>
  );
}

function ActiveTurns({ turns, catalog, onChanged }: { turns: TurnRecord[]; catalog: CatalogView | undefined; onChanged: () => void }) {
  const describe = useAdminFailure();
  const [stopping, setStopping] = useState<string | null>(null);
  /** The turn the administrator is being asked about. */
  const [asking, setAsking] = useState<TurnRecord | null>(null);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  const stop = (turn: TurnRecord): void => {
    setStopping(turn.id);
    setMessage(null);
    stopTurnAsAdmin(turn.id)
      .then(
        () => {
          setMessage({ text: 'The turn was stopped. Its credential is withdrawn as it ends.', error: false });
        },
        (failure: unknown) => {
          setMessage({ text: describe(failure), error: true });
        },
      )
      .finally(() => {
        setStopping(null);
        onChanged();
      });
  };

  return (
    <>
      <DataTable label="Active turns">
        <thead>
          <tr>
            <th className={TH} scope="col">
              Started
            </th>
            <th className={TH} scope="col">
              State
            </th>
            <th className={TH} scope="col">
              Agent and model
            </th>
            <th className={cn(TH, NUM)} scope="col">
              Waiting for answers
            </th>
            <th className={TH} scope="col">
              <span className="sr-only">Action</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {turns.length === 0 && <EmptyRow columns={5}>No turn is running.</EmptyRow>}
          {turns.map((turn) => (
            <tr key={turn.id}>
              <td className={TD}>{formatDateTime(turn.startedAt)}</td>
              <td className={TD}>
                <TurnStatusLabel status={turn.status} />
                {turn.playground && <Tag className="ml-2">Playground</Tag>}
              </td>
              <td className={TD}>{pairLabel(catalog, turn)}</td>
              <td className={cn(TD, NUM)}>{formatDuration(turn.waitingMs)}</td>
              <td className={cn(TD, 'text-right')}>
                <Button
                  aria-label={`Stop the turn started ${formatDateTime(turn.startedAt)}`}
                  disabled={stopping !== null}
                  onClick={() => {
                    setAsking(turn);
                  }}
                  size="xs"
                  variant="outline"
                >
                  <OctagonXIcon aria-hidden />
                  {stopping === turn.id ? 'Stopping...' : 'Stop'}
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </DataTable>
      <p aria-live="polite" className={cn('mt-2 min-h-5 text-sm', message?.error === true ? 'text-destructive' : 'text-muted-foreground')}>
        {message?.text}
      </p>
      <AlertDialog
        onOpenChange={(open) => {
          if (!open) setAsking(null);
        }}
        open={asking !== null}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Stop this turn?</AlertDialogTitle>
            <AlertDialogDescription>
              The turn{asking === null ? '' : ` started ${formatDateTime(asking.startedAt)}`} ends now and its partial answer is kept. A stopped turn
              cannot be continued.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button
              onClick={() => {
                if (asking !== null) stop(asking);
                setAsking(null);
              }}
              variant="destructive"
            >
              Stop turn
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

const tokens = (turn: TurnRecord): string =>
  turn.inputTokens === null && turn.outputTokens === null ? MISSING : `${formatCount(turn.inputTokens)} / ${formatCount(turn.outputTokens)}`;

/** Where the turn's sandbox came from: the largest difference between two otherwise equal runs. */
export function sandboxOrigin({ sandboxCreated, sandboxPooled }: Pick<TurnRecord, 'sandboxCreated' | 'sandboxPooled'>): string {
  if (sandboxCreated === null) return 'No sandbox';
  if (sandboxPooled === true) return 'From the warm pool';
  return sandboxCreated ? 'New sandbox' : 'Reused sandbox';
}

const isProfile = (id: string): id is ProfileId => Object.hasOwn(PROFILE_LABELS, id);

/** The settings a run started with, as recorded on the turn. */
export function runSettings({ runtime }: Pick<TurnRecord, 'runtime'>): string {
  if (runtime === null) return 'Settings not recorded';
  const { effort, maxOutputTokens, profileId, skills } = runtime;
  return [
    ...(profileId === null ? [] : [`${isProfile(profileId) ? PROFILE_LABELS[profileId] : profileId} profile`]),
    effort === null ? 'default effort' : `${effort} effort`,
    ...(maxOutputTokens === null ? [] : [`at most ${formatCount(maxOutputTokens)} tokens out`]),
    ...(skills.length === 0 ? [] : [`skills: ${skills.map((skill) => `${skill.name} v${String(skill.version)}`).join(', ')}`]),
  ].join(', ');
}

/** Turn records as a table. Used for the recent turns here and for playground runs. */
export function TurnTable({ turns, catalog, label, promptColumn = false }: { turns: TurnRecord[]; catalog: CatalogView | undefined; label: string; promptColumn?: boolean }) {
  return (
    <DataTable label={label}>
      <thead>
        <tr>
          <th className={TH} scope="col">
            Started
          </th>
          <th className={TH} scope="col">
            Agent and model
          </th>
          {promptColumn && (
            <>
              <th className={TH} scope="col">
                Prompt version
              </th>
              <th className={TH} scope="col">
                Starting conditions
              </th>
            </>
          )}
          <th className={TH} scope="col">
            Outcome
          </th>
          <th className={cn(TH, NUM)} scope="col">
            Active time
          </th>
          {!promptColumn && (
            <th className={cn(TH, NUM)} scope="col">
              Waiting
            </th>
          )}
          <th className={cn(TH, NUM)} scope="col">
            First output
          </th>
          <th className={cn(TH, NUM)} scope="col">
            Tokens in / out
          </th>
          <th className={cn(TH, NUM)} scope="col">
            Est. cost
          </th>
          <th className={TH} scope="col">
            Error code
          </th>
        </tr>
      </thead>
      <tbody>
        {turns.length === 0 && <EmptyRow columns={promptColumn ? 10 : 9}>{promptColumn ? 'No playground run yet.' : 'No turn has run yet.'}</EmptyRow>}
        {turns.map((turn) => (
          <tr key={turn.id}>
            <td className={TD}>{formatDateTime(turn.startedAt)}</td>
            <td className={TD}>{pairLabel(catalog, turn)}</td>
            {promptColumn && (
              <>
                <td className={TD}>{turn.promptVersion === null ? 'None' : `Version ${turn.promptVersion}`}</td>
                <td className={cn(TD, 'min-w-44 whitespace-normal')}>
                  {sandboxOrigin(turn)}
                  <span className="block text-muted-foreground text-xs">{runSettings(turn)}</span>
                </td>
              </>
            )}
            <td className={TD}>
              <TurnStatusLabel status={turn.status} />
              {!promptColumn && turn.playground && <Tag className="ml-2">Playground</Tag>}
            </td>
            <td className={cn(TD, NUM)}>{formatDuration(turn.activeMs)}</td>
            {!promptColumn && <td className={cn(TD, NUM)}>{formatDuration(turn.waitingMs)}</td>}
            <td className={cn(TD, NUM)}>{formatDuration(turn.firstOutputMs)}</td>
            <td className={cn(TD, NUM)}>
              {tokens(turn)}
              {promptColumn && (
                <span className="block text-muted-foreground text-xs">
                  cache {formatCount(turn.cacheReadTokens)} read, {formatCount(turn.cacheWriteTokens)} written
                </span>
              )}
            </td>
            <td className={cn(TD, NUM)}>{formatUsd(turn.usageCostMicroUsd)}</td>
            <td className={cn(TD, 'font-mono text-xs')}>{turn.errorCode ?? MISSING}</td>
          </tr>
        ))}
      </tbody>
    </DataTable>
  );
}
