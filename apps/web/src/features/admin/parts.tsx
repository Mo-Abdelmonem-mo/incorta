import { CircleAlertIcon, CircleCheckIcon, CircleSlashIcon, LoaderCircleIcon, MessageCircleQuestionIcon } from 'lucide-react';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useId } from 'react';
import { describeError, errorCode } from '@/api/errors';
import type { TurnStatus } from '@/api/types';
import { ErrorState } from '@/components/state-views';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { type Resource, useResource } from '@/lib/use-resource';
import { cn } from '@/lib/utils';

/**
 * Called when the API says this browser is not an administrator any more (the session ran
 * out, or the role was taken away). The shell then asks the server who the browser is.
 */
export const AdminSessionContext = createContext<() => void>(() => undefined);

const NOT_ADMIN: ReadonlySet<string> = new Set(['admin_required', 'not_signed_in']);

/** Reports a refused control-center request to the shell. Use for failures of actions. */
export function useAdminFailure(): (error: unknown) => string {
  const recheck = useContext(AdminSessionContext);
  return useCallback(
    (error: unknown) => {
      if (NOT_ADMIN.has(errorCode(error) ?? '')) recheck();
      return describeError(error);
    },
    [recheck],
  );
}

export type Refreshable<T> = Resource<T> & {
  reload: () => void;
  set: (data: T) => void;
  /** Reads again without showing the loading state. A failure keeps what is shown. */
  refresh: () => void;
};

export function useRefreshable<T>(load: (signal?: AbortSignal) => Promise<T>, deps: ReadonlyArray<unknown>): Refreshable<T> {
  const resource = useResource<T>((signal) => load(signal), deps);
  const { set } = resource;
  // `load` closes over exactly `deps`, as `useResource` expects.
  const refresh = useCallback(() => {
    load().then(set, () => undefined);
  }, [...deps, set]);
  return { ...resource, refresh };
}

interface ResourceViewProps<T> {
  resource: Resource<T> & { reload: () => void };
  /** What failed, for the error title: "The overview". */
  name: string;
  children: (data: T) => ReactNode;
}

/** Loading, failure and data for one request, the same way on every screen. */
export function ResourceView<T>({ resource, name, children }: ResourceViewProps<T>) {
  const recheck = useContext(AdminSessionContext);
  const code = resource.status === 'error' ? errorCode(resource.error) : undefined;
  useEffect(() => {
    if (code !== undefined && NOT_ADMIN.has(code)) recheck();
  }, [code, recheck]);

  if (resource.status === 'loading') {
    return (
      <div aria-busy="true" aria-label={`Loading ${name.toLowerCase()}`} className="grid gap-3" role="status">
        <Skeleton className="h-24 w-full rounded-2xl" />
        <Skeleton className="h-40 w-full rounded-2xl" />
      </div>
    );
  }
  if (resource.status === 'error') {
    return (
      <ErrorState
        className="h-auto rounded-2xl border bg-paper py-10"
        message={describeError(resource.error)}
        onRetry={resource.reload}
        title={`${name} could not be loaded`}
      />
    );
  }
  return <>{children(resource.data)}</>;
}

interface PageHeaderProps {
  title: string;
  description: string;
  children?: ReactNode;
}

export function PageHeader({ title, description, children }: PageHeaderProps) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h1 className="font-bold text-2xl text-heading">{title}</h1>
        <p className="mt-1 max-w-3xl text-muted-foreground text-sm">{description}</p>
      </div>
      {children !== undefined && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </div>
  );
}

interface SectionProps {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}

/** One titled block of a screen: white, thin border, no shadow. */
export function Section({ title, description, actions, children, className }: SectionProps) {
  const id = useId();
  return (
    <section aria-labelledby={id} className={cn('min-w-0 rounded-2xl border bg-paper p-4 sm:p-5', className)}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="font-bold text-base text-heading" id={id}>
            {title}
          </h2>
          {description !== undefined && <p className="mt-0.5 max-w-3xl text-muted-foreground text-sm">{description}</p>}
        </div>
        {actions}
      </div>
      <div className="mt-3 min-w-0">{children}</div>
    </section>
  );
}

/**
 * A table that scrolls sideways inside its own box on a narrow screen, so the page never
 * does. The box can be focused, which is what lets a keyboard scroll it. It is a group, not a
 * region: the section around it is already the landmark, often with the same name.
 * It is positioned so that visually hidden text in a cell (absolutely placed) scrolls with
 * the table instead of widening the page.
 */
export function DataTable({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div aria-label={label} className={cn('relative max-w-full overflow-x-auto rounded-lg border', className)} role="group" tabIndex={0}>
      <table className="w-full border-collapse text-left text-sm tabular-nums">{children}</table>
    </div>
  );
}

export const TH = 'whitespace-nowrap border-b bg-background px-3 py-2 font-semibold text-heading text-xs';
export const TD = 'whitespace-nowrap border-b px-3 py-2 align-top text-foreground';
export const NUM = 'text-right';

/** Says in words that a table has no rows. */
export function EmptyRow({ columns, children }: { columns: number; children: ReactNode }) {
  return (
    <tr>
      <td className="px-3 py-4 text-muted-foreground text-sm" colSpan={columns}>
        {children}
      </td>
    </tr>
  );
}

const STATUSES: Readonly<Record<TurnStatus, { label: string; tone: string }>> = {
  running: { label: 'Running', tone: 'text-heading' },
  awaiting_answer: { label: 'Waiting for an answer', tone: 'text-warning' },
  completed: { label: 'Completed', tone: 'text-success' },
  failed: { label: 'Failed', tone: 'text-destructive' },
  cancelled: { label: 'Stopped', tone: 'text-muted-foreground' },
  interrupted: { label: 'Interrupted', tone: 'text-destructive' },
};

function StatusIcon({ status }: { status: TurnStatus }) {
  const className = 'size-3.5 shrink-0';
  switch (status) {
    case 'running':
      return <LoaderCircleIcon aria-hidden className={cn(className, 'motion-safe:animate-spin')} />;
    case 'awaiting_answer':
      return <MessageCircleQuestionIcon aria-hidden className={className} />;
    case 'completed':
      return <CircleCheckIcon aria-hidden className={className} />;
    case 'cancelled':
      return <CircleSlashIcon aria-hidden className={className} />;
    case 'failed':
    case 'interrupted':
      return <CircleAlertIcon aria-hidden className={className} />;
  }
}

export const turnStatusText = (status: TurnStatus): string => STATUSES[status].label;

/** How a turn ended, or what it is doing, as an icon and words. */
export function TurnStatusLabel({ status, className }: { status: TurnStatus; className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-1 font-semibold text-xs', STATUSES[status].tone, className)}>
      <StatusIcon status={status} />
      {STATUSES[status].label}
    </span>
  );
}

/** A short label in a thin outline: "Playground", "Active". */
export function Tag({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn('inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-semibold text-heading text-xs', className)}>{children}</span>;
}

/** A message next to the control it is about. Errors are announced at once. */
export function FieldNote({ id, error, children }: { id?: string; error?: boolean; children: ReactNode }) {
  return (
    <p className={cn('text-xs', error === true ? 'text-destructive' : 'text-muted-foreground')} id={id} role={error === true ? 'alert' : undefined}>
      {children}
    </p>
  );
}

export interface PickOption {
  value: string;
  label: string;
  disabled?: boolean;
}

interface PickFieldProps {
  label: string;
  value: string;
  options: ReadonlyArray<PickOption>;
  onChange: (value: string) => void;
  disabled?: boolean;
  /** The label is read out but not shown: the table or row around the field already names it. */
  labelHidden?: boolean;
  placeholder?: string;
  /** What is wrong with the choice. Shown under the field and tied to it. */
  error?: string | undefined;
  className?: string;
}

/** A labelled choice of one value from a short list. */
export function PickField({ label, value, options, onChange, disabled = false, labelHidden = false, placeholder, error, className }: PickFieldProps) {
  const id = useId();
  return (
    <div className={cn('grid min-w-0 gap-1.5', className)}>
      <label className={labelHidden ? 'sr-only' : 'font-semibold text-sm'} htmlFor={id}>
        {label}
      </label>
      <Select disabled={disabled} onValueChange={onChange} value={value}>
        <SelectTrigger aria-describedby={error === undefined ? undefined : `${id}-error`} aria-invalid={error !== undefined} className="w-full min-w-0 bg-paper" id={id}>
          <SelectValue placeholder={placeholder ?? label} />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem disabled={option.disabled === true} key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {error !== undefined && (
        <FieldNote error id={`${id}-error`}>
          {error}
        </FieldNote>
      )}
    </div>
  );
}
