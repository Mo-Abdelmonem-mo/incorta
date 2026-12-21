import { CirclePauseIcon, CirclePlayIcon, OctagonXIcon } from 'lucide-react';
import { type SyntheticEvent, useId, useState } from 'react';
import { emergencyStop, getLimits, type Limits, type LimitsView, setLimits, setPaused } from '@/api/admin';
import { errorCode } from '@/api/errors';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useFocusInvalid } from '@/lib/focus-invalid';
import { formatSeconds, formatUsd, parseUsd, usdInputValue } from '@/lib/format';
import { useResource } from '@/lib/use-resource';
import { cn } from '@/lib/utils';
import { AuditLog } from './AuditLog';
import { type LimitField, limitProblems } from './catalog';
import { FieldNote, PageHeader, ResourceView, Section, useAdminFailure } from './parts';

/** Spending and turn limits, the stop controls, and the record of who changed what. */
export function LimitsScreen() {
  const limits = useResource((signal) => getLimits(signal), []);
  // Bumped after every change made here, so the audit log shows it.
  const [auditKey, setAuditKey] = useState(0);
  const changed = (view: LimitsView): void => {
    limits.set(view);
    setAuditKey((key) => key + 1);
  };

  return (
    <>
      <PageHeader
        description="Limits can be tightened here and loosened only in the host configuration. Every change made in the Control Center is recorded in the audit log below."
        title="Limits & Security"
      />
      <ResourceView name="The limits" resource={limits}>
        {(data) => (
          <>
            <StopControls onChanged={changed} view={data} />
            <LimitsForm onChanged={changed} view={data} />
            <FixedValues view={data} />
          </>
        )}
      </ResourceView>
      <AuditLog key={auditKey} />
    </>
  );
}

interface ControlsProps {
  view: LimitsView;
  onChanged: (view: LimitsView) => void;
}

/** What an administrator calls each stored setting. */
const DAMAGED_NAMES: Readonly<Record<string, string>> = {
  limits: 'the limits',
  paused: 'the pause switch',
  disabled_pairs: 'the model switches',
  profiles: 'the profiles',
  active_prompt: 'the active instructions',
};

function StopControls({ view, onChanged }: ControlsProps) {
  const describe = useAdminFailure();
  const [pending, setPending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  const pause = (paused: boolean): void => {
    setPending(true);
    setMessage(null);
    setPaused(paused)
      .then(
        (next) => {
          onChanged(next);
          setMessage({ text: paused ? 'New turns are paused. Running turns continue.' : 'New turns can start again.', error: false });
        },
        (failure: unknown) => {
          setMessage({ text: describe(failure), error: true });
        },
      )
      .finally(() => {
        setPending(false);
      });
  };

  const stopEverything = (): void => {
    setPending(true);
    setMessage(null);
    emergencyStop()
      .then(
        async ({ stopped }) => {
          setMessage({
            text: `Emergency stop done: ${stopped === 1 ? '1 running turn was' : `${stopped} running turns were`} stopped. New turns stay paused until you resume them.`,
            error: false,
          });
          onChanged(await getLimits());
        },
        async (failure: unknown) => {
          setMessage({ text: `The emergency stop did not complete. ${describe(failure)}`, error: true });
          // Running turns are stopped even when the pause could not be saved.
          await getLimits().then(onChanged, () => undefined);
        },
      )
      .catch((failure: unknown) => {
        // The stop itself worked; only reading the state back failed.
        setMessage({ text: `The emergency stop was done, but the current state could not be read. ${describe(failure)}`, error: true });
      })
      .finally(() => {
        setPending(false);
        setConfirming(false);
      });
  };

  return (
    <Section description="Pausing stops new turns from starting; running turns continue. The emergency stop also ends every running turn." title="New turns">
      {view.damaged.length > 0 ? (
        <p className="mb-3 font-semibold text-destructive text-sm" role="alert">
          A stored setting cannot be read ({view.damaged.map((key) => DAMAGED_NAMES[key] ?? key).join(', ')}), so no turn can start. Save it again to repair
          it.
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-3">
        {view.paused ? (
          <span className="inline-flex items-center gap-1.5 font-semibold text-sm text-warning" data-state="paused">
            <CirclePauseIcon aria-hidden className="size-4" />
            New turns are paused
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 font-semibold text-sm text-success" data-state="allowed">
            <CirclePlayIcon aria-hidden className="size-4" />
            New turns are allowed
          </span>
        )}
        <Button
          disabled={pending}
          onClick={() => {
            pause(!view.paused);
          }}
          size="sm"
          variant="outline"
        >
          {view.paused ? 'Resume new turns' : 'Pause new turns'}
        </Button>
        <Button
          className="sm:ml-auto"
          disabled={pending}
          onClick={() => {
            setConfirming(true);
          }}
          size="sm"
          variant="destructive"
        >
          <OctagonXIcon aria-hidden />
          Emergency stop
        </Button>
      </div>
      <p aria-live="polite" className={cn('mt-2 min-h-5 text-sm', message?.error === true ? 'text-destructive' : 'text-foreground')} role="status">
        {message?.text}
      </p>
      <AlertDialog
        onOpenChange={(open) => {
          if (!open && !pending) setConfirming(false);
        }}
        open={confirming}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Stop every running turn?</AlertDialogTitle>
            <AlertDialogDescription>
              Every turn that is running or waiting for an answer, on every account, is stopped now. What each one has produced so far is kept,
              and its credential is withdrawn as it ends. New turns are paused and stay paused until an administrator resumes them. Stopped
              turns cannot be continued.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
            <Button disabled={pending} onClick={stopEverything} variant="destructive">
              {pending ? 'Stopping...' : 'Stop all turns'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Section>
  );
}

type FormValues = Record<LimitField, string>;

const toForm = (limits: Limits): FormValues => ({
  anthropic: usdInputValue(limits.spendLimitMicroUsd.anthropic),
  openai: usdInputValue(limits.spendLimitMicroUsd.openai),
  reservation: usdInputValue(limits.reservationMicroUsd),
  maxTurnSeconds: String(limits.maxTurnSeconds),
  maxActiveTurns: String(limits.maxActiveTurns),
});

const wholeNumber = (text: string): number | undefined => (/^\d{1,9}$/.test(text.trim()) ? Number(text.trim()) : undefined);

/** Reads the form. Returns the limits, or what is wrong with each field that cannot be read. */
export function readLimitsForm(values: FormValues): { limits: Limits; problems?: undefined } | { limits?: undefined; problems: Partial<Record<LimitField, string>> } {
  const problems: Partial<Record<LimitField, string>> = {};
  const amount = (field: 'anthropic' | 'openai' | 'reservation'): number => {
    const parsed = parseUsd(values[field]);
    if (parsed === undefined) problems[field] = 'Enter an amount in US dollars, such as 25 or 0.5.';
    return parsed ?? 0;
  };
  const count = (field: 'maxTurnSeconds' | 'maxActiveTurns'): number => {
    const parsed = wholeNumber(values[field]);
    if (parsed === undefined || parsed < 1) problems[field] = 'Enter a whole number of 1 or more.';
    return parsed ?? 0;
  };
  const limits: Limits = {
    spendLimitMicroUsd: { anthropic: amount('anthropic'), openai: amount('openai') },
    reservationMicroUsd: amount('reservation'),
    maxTurnSeconds: count('maxTurnSeconds'),
    maxActiveTurns: count('maxActiveTurns'),
  };
  return Object.keys(problems).length > 0 ? { problems } : { limits };
}

function LimitsForm({ view, onChanged }: ControlsProps) {
  const describe = useAdminFailure();
  const { bounds } = view;
  const [values, setValues] = useState<FormValues>(() => toForm(view.limits));
  const [problems, setProblems] = useState<Partial<Record<LimitField, string>>>({});
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const { formRef, focusInvalid } = useFocusInvalid();

  const change = (field: LimitField, value: string): void => {
    setValues((current) => ({ ...current, [field]: value }));
    setProblems((current) => Object.fromEntries(Object.entries(current).filter(([name]) => name !== field)));
  };

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (saving) return;
    setMessage(null);
    const read = readLimitsForm(values);
    const found = read.limits === undefined ? read.problems : limitProblems(read.limits, bounds);
    setProblems(found);
    if (read.limits === undefined || Object.keys(found).length > 0) {
      setMessage({ text: 'Nothing was saved. Check the marked fields.', error: true });
      focusInvalid();
      return;
    }
    setSaving(true);
    setLimits(read.limits)
      .then(
        (next) => {
          onChanged(next);
          setValues(toForm(next.limits));
          setMessage({ text: 'The limits were saved. They apply to turns that start from now on.', error: false });
        },
        (failure: unknown) => {
          // The host's limits may have been tightened since this page loaded.
          setMessage({
            text:
              errorCode(failure) === 'outside_host_limits'
                ? 'Nothing was saved: a value is looser than the host configuration allows. Reload the page to see the current host limits.'
                : `Nothing was saved. ${describe(failure)}`,
            error: true,
          });
        },
      )
      .finally(() => {
        setSaving(false);
      });
  };

  const field = (name: LimitField, label: string, bound: string, unit: 'usd' | 'count') => (
    <LimitInput bound={bound} error={problems[name]} label={label} onChange={(value) => { change(name, value); }} unit={unit} value={values[name]} />
  );

  return (
    <Section
      description="These can be tightened here and loosened only in the host configuration. The host's value is shown beside each field. They apply to turns that start after saving."
      title="Limits"
    >
      <form className="grid gap-4" noValidate onSubmit={submit} ref={formRef}>
        <div className="grid gap-4 md:grid-cols-2">
          {field('anthropic', 'Anthropic spending limit (USD)', `Host limit: at most ${formatUsd(bounds.spendLimitMicroUsd.anthropic)}. Total charged by reservation accounting, over all time.`, 'usd')}
          {field('openai', 'OpenAI spending limit (USD)', `Host limit: at most ${formatUsd(bounds.spendLimitMicroUsd.openai)}. Total charged by reservation accounting, over all time.`, 'usd')}
          {field('reservation', 'Reservation per turn (USD)', `Host value: at least ${formatUsd(bounds.reservationMicroUsd)}. Set aside against the limit before a turn starts; a higher value is stricter.`, 'usd')}
          {field('maxTurnSeconds', 'Longest turn (seconds)', `Host limit: at most ${bounds.maxTurnSeconds} seconds (${formatSeconds(bounds.maxTurnSeconds)}). Time spent waiting for an answer is not counted.`, 'count')}
          {field('maxActiveTurns', 'Turns running at once', `Host limit: at most ${bounds.maxActiveTurns}.`, 'count')}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button disabled={saving} type="submit">
            {saving ? 'Saving...' : 'Save limits'}
          </Button>
          <Button
            disabled={saving}
            onClick={() => {
              setValues(toForm(view.limits));
              setProblems({});
              setMessage(null);
            }}
            type="button"
            variant="outline"
          >
            Reset
          </Button>
          <p aria-live="polite" className={cn('text-sm', message?.error === true ? 'text-destructive' : 'text-muted-foreground')}>
            {message?.text}
          </p>
        </div>
      </form>
    </Section>
  );
}

interface LimitInputProps {
  label: string;
  value: string;
  bound: string;
  unit: 'usd' | 'count';
  error: string | undefined;
  onChange: (value: string) => void;
}

function LimitInput({ label, value, bound, unit, error, onChange }: LimitInputProps) {
  const id = useId();
  return (
    <div className="grid min-w-0 content-start gap-1.5">
      <label className="font-semibold text-sm" htmlFor={id}>
        {label}
      </label>
      <Input
        aria-describedby={error === undefined ? `${id}-bound` : `${id}-error ${id}-bound`}
        aria-invalid={error !== undefined}
        autoComplete="off"
        className="bg-paper tabular-nums"
        id={id}
        inputMode={unit === 'usd' ? 'decimal' : 'numeric'}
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
      <FieldNote id={`${id}-bound`}>{bound}</FieldNote>
    </div>
  );
}

function FixedValues({ view }: { view: LimitsView }) {
  const { fixed, pool } = view;
  const ready = pool.destinations.map((entry) => `${entry.ready} for ${entry.host}`).join(', ');
  const poolState =
    pool.target === 0
      ? 'Off'
      : [
          `${pool.target} for each provider with a key. Ready now: ${ready === '' ? 'none' : ready}`,
          pool.creating > 0 ? `; ${pool.creating} being created. ` : '. ',
          pool.replenishing ? 'Refilled in the background' : 'Not refilled while new turns are paused',
          pool.lastFailure === null ? '' : `. Last problem: ${pool.lastFailure}`,
        ].join('');
  const rows: ReadonlyArray<[string, string]> = [
    ['Sandboxes kept ready, without credentials or data', poolState],
    ['Wait for an answer to a question', `${formatSeconds(fixed.questionWaitSeconds)}, then the turn is stopped`],
    ['Sandbox CPU', fixed.sandboxCpu],
    ['Sandbox memory', fixed.sandboxMemory],
    ['Sandbox lifetime after its last turn began', formatSeconds(fixed.sandboxLifetimeSeconds)],
    ['Sign-in attempts, per account', `${fixed.rateLimits.signInsPerQuarterHour} in 15 minutes`],
    ['Turns started, per account', `${fixed.rateLimits.turnsPerMinute} a minute`],
    ['Control Center requests, per administrator', `${fixed.rateLimits.adminRequestsPerMinute} a minute`],
  ];
  return (
    <Section description="Set by the host configuration and the sandbox image. Shown for reference; they cannot be changed here." title="Fixed by the host">
      <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
        {rows.map(([label, value]) => (
          <div className="flex min-w-0 flex-wrap justify-between gap-x-3 border-b py-1.5" key={label}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="font-semibold text-foreground tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
    </Section>
  );
}
