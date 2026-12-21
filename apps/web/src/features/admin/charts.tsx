import { useEffect, useState } from 'react';
import { getSeries, type SeriesPoint, type SeriesView, type SeriesWindow } from '@/api/admin';
import { formatCount, formatDuration, formatUsd, MISSING } from '@/lib/format';
import { cn } from '@/lib/utils';
import { DataTable, NUM, PickField, ResourceView, Section, TD, TH, useRefreshable } from './parts';

/** One bar or one point of a line. Null: nothing was measured there, which is not a zero. */
export interface ChartPoint {
  label: string;
  value: number | null;
}

/** The drawing's own coordinates. It is stretched to the width it is given, so it has no size in pixels. */
const WIDTH = 280;
const HEIGHT = 64;
const GAP = 2;

const WINDOWS: ReadonlyArray<{ value: SeriesWindow; label: string }> = [
  { value: 'days', label: 'Last 14 days, by day' },
  { value: 'hours', label: 'Last 24 hours, by hour' },
];

/** The largest value, or 0 when nothing was measured. */
export const chartMax = (points: ReadonlyArray<ChartPoint>): number => points.reduce((max, point) => Math.max(max, point.value ?? 0), 0);

/**
 * What a chart says, in words, for whoever cannot see it: how many points, the highest and
 * where, and the latest. The full numbers are in the table under the charts.
 */
export function chartSummary(title: string, points: ReadonlyArray<ChartPoint>, format: (value: number) => string): string {
  const measured = points.filter((point): point is { label: string; value: number } => point.value !== null);
  if (measured.length === 0) return `${title}: nothing was measured.`;
  const highest = measured.reduce((top, point) => (point.value > top.value ? point : top));
  const latest = measured[measured.length - 1] ?? highest;
  return `${title}: ${String(points.length)} points. Highest ${format(highest.value)} at ${highest.label}. Latest ${format(latest.value)} at ${latest.label}.`;
}

/** Where each point sits in the drawing. Exported so the geometry can be checked without a browser. */
export function chartLayout(points: ReadonlyArray<ChartPoint>): Array<{ x: number; width: number; y: number; height: number } | null> {
  const max = chartMax(points);
  const slot = WIDTH / Math.max(1, points.length);
  return points.map((point, index) => {
    if (point.value === null) return null;
    // A value of zero keeps a thin mark on the baseline, so "none" is visible and is not a gap.
    const height = max === 0 ? 1 : Math.max(1, (point.value / max) * (HEIGHT - 2));
    return { x: index * slot + GAP / 2, width: Math.max(1, slot - GAP), y: HEIGHT - height, height };
  });
}

interface ChartProps {
  title: string;
  /** The one figure to read first, already formatted, and what it is. */
  headline: string;
  headlineLabel: string;
  points: ReadonlyArray<ChartPoint>;
  format: (value: number) => string;
  kind: 'bars' | 'line';
}

/**
 * A small chart of one measure. The picture has a name that says what it shows; the same
 * numbers are in the table under the charts. Nothing moves, so there is no motion to reduce.
 */
export function MiniChart({ title, headline, headlineLabel, points, format, kind }: ChartProps) {
  const layout = chartLayout(points);
  const max = chartMax(points);
  // A line is drawn through the middle of each measured point; a gap in the data breaks it.
  const segments: string[][] = [[]];
  layout.forEach((mark) => {
    if (mark === null) segments.push([]);
    else segments[segments.length - 1]?.push(`${(mark.x + mark.width / 2).toFixed(1)},${mark.y.toFixed(1)}`);
  });
  return (
    <figure className="min-w-0 rounded-lg border p-3">
      <figcaption className="font-semibold text-muted-foreground text-xs">{title}</figcaption>
      <p className="mt-0.5 text-sm">
        <span className="font-bold text-heading text-xl tabular-nums">{headline}</span> <span className="text-muted-foreground text-xs">{headlineLabel}</span>
      </p>
      <svg
        aria-label={chartSummary(title, points, format)}
        className="mt-2 block h-16 w-full"
        preserveAspectRatio="none"
        role="img"
        viewBox={`0 0 ${String(WIDTH)} ${String(HEIGHT)}`}
      >
        <line className="stroke-border" strokeWidth="1" vectorEffect="non-scaling-stroke" x1="0" x2={WIDTH} y1={HEIGHT - 0.5} y2={HEIGHT - 0.5} />
        {kind === 'line' &&
          segments
            .filter((segment) => segment.length > 1)
            .map((segment) => (
              <polyline className="fill-none stroke-primary" key={segment[0]} points={segment.join(' ')} strokeWidth="2" vectorEffect="non-scaling-stroke" />
            ))}
        {layout.map((mark, index) => {
          const point = points[index];
          if (mark === null || point?.value == null) return null;
          return kind === 'bars' ? (
            <rect className="fill-primary" height={mark.height} key={point.label} width={mark.width} x={mark.x} y={mark.y}>
              <title>{`${point.label}: ${format(point.value)}`}</title>
            </rect>
          ) : (
            <rect className="fill-primary" height="4" key={point.label} width="4" x={mark.x + mark.width / 2 - 2} y={Math.max(0, mark.y - 2)}>
              <title>{`${point.label}: ${format(point.value)}`}</title>
            </rect>
          );
        })}
      </svg>
      <p className="mt-1 flex justify-between gap-2 text-muted-foreground text-xs tabular-nums">
        <span>{points[0]?.label ?? ''}</span>
        <span>Highest {max === 0 && points.every((point) => point.value === null) ? MISSING : format(max)}</span>
        <span>{points[points.length - 1]?.label ?? ''}</span>
      </p>
    </figure>
  );
}

/** "2026-12-21" as "21 Dec", "2026-12-21 14:00" as "14:00": short enough to sit under a chart. */
export function bucketLabel(bucket: string, window: SeriesWindow): string {
  if (window === 'hours') return bucket.slice(11) || bucket;
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(bucket.slice(5, 7)) - 1];
  return month === undefined ? bucket : `${bucket.slice(8, 10)} ${month}`;
}

const total = (points: ReadonlyArray<SeriesPoint>, pick: (point: SeriesPoint) => number): number => points.reduce((sum, point) => sum + pick(point), 0);

/** The latest point that has the measurement, or undefined when none has. */
export function latestMeasured(points: ReadonlyArray<SeriesPoint>, pick: (point: SeriesPoint) => number | null): number | undefined {
  for (let index = points.length - 1; index >= 0; index -= 1) {
    const point = points[index];
    const value = point === undefined ? null : pick(point);
    if (value !== null) return value;
  }
  return undefined;
}

/** Charts of turns over time, from the turn records. `tick` changes when the screen is refreshed. */
export function OperationsCharts({ tick }: { tick: number }) {
  const [window, setWindow] = useState<SeriesWindow>('days');
  const series = useRefreshable<SeriesView>((signal) => getSeries(window, signal), [window]);
  const { refresh } = series;
  useEffect(() => {
    if (tick > 0) refresh();
  }, [tick, refresh]);

  return (
    <Section
      actions={
        <PickField
          className="w-56"
          label="Window of the charts"
          labelHidden
          onChange={(value) => {
            setWindow(value === 'hours' ? 'hours' : 'days');
          }}
          options={WINDOWS}
          value={window}
        />
      }
      description="Turns by when they started, in the server's time zone. Cost is an estimate from the tokens agents reported, not a charge."
      title="Trends"
    >
      <ResourceView name="The trends" resource={series}>
        {(view) => <Charts view={view} />}
      </ResourceView>
    </Section>
  );
}

function Charts({ view }: { view: SeriesView }) {
  const { points, window } = view;
  if (total(points, (point) => point.turns) === 0) {
    return <p className="text-muted-foreground text-sm">No turn was started in this window, so there is nothing to draw.</p>;
  }
  const marks = (pick: (point: SeriesPoint) => number | null): ChartPoint[] => points.map((point) => ({ label: bucketLabel(point.bucket, window), value: pick(point) }));
  const unit = window === 'days' ? 'day' : 'hour';
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <MiniChart
          format={formatCount}
          headline={formatCount(total(points, (point) => point.turns))}
          headlineLabel="in the window"
          kind="bars"
          points={marks((point) => point.turns)}
          title={`Turns started per ${unit}`}
        />
        <MiniChart
          format={formatCount}
          headline={formatCount(total(points, (point) => point.failed))}
          headlineLabel="in the window"
          kind="bars"
          points={marks((point) => point.failed)}
          title={`Failed or interrupted turns per ${unit}`}
        />
        <MiniChart
          format={formatUsd}
          headline={formatUsd(total(points, (point) => point.usageCostMicroUsd))}
          headlineLabel="estimate, in the window"
          kind="bars"
          points={marks((point) => point.usageCostMicroUsd)}
          title={`Estimated cost per ${unit}`}
        />
        <MiniChart
          format={formatDuration}
          headline={formatDuration(latestMeasured(points, (point) => point.firstOutputP50))}
          headlineLabel={`latest ${unit} with a measurement`}
          kind="line"
          points={marks((point) => point.firstOutputP50)}
          title={`Median time to first output per ${unit}`}
        />
      </div>
      <details className="mt-3">
        <summary className="cursor-pointer font-semibold text-heading text-sm">Show the numbers behind the charts</summary>
        <DataTable className="mt-2" label="Numbers behind the charts">
          <thead>
            <tr>
              <th className={TH} scope="col">
                {window === 'days' ? 'Day' : 'Hour'}
              </th>
              {['Turns', 'Failed', 'Est. cost', 'First output p50', 'First output p95', 'Active time p50', 'New sandbox', 'From the warm pool', 'Reattached'].map((heading) => (
                <th className={cn(TH, NUM)} key={heading} scope="col">
                  {heading}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {points.map((point) => (
              <tr key={point.bucket}>
                <th className={cn(TD, 'font-semibold')} scope="row">
                  {point.bucket}
                </th>
                <td className={cn(TD, NUM)}>{formatCount(point.turns)}</td>
                <td className={cn(TD, NUM)}>{formatCount(point.failed)}</td>
                <td className={cn(TD, NUM)}>{formatUsd(point.usageCostMicroUsd)}</td>
                <td className={cn(TD, NUM)}>{formatDuration(point.firstOutputP50)}</td>
                <td className={cn(TD, NUM)}>{formatDuration(point.firstOutputP95)}</td>
                <td className={cn(TD, NUM)}>{formatDuration(point.activeP50)}</td>
                <td className={cn(TD, NUM)}>{formatCount(point.sandboxNew)}</td>
                <td className={cn(TD, NUM)}>{formatCount(point.sandboxPooled)}</td>
                <td className={cn(TD, NUM)}>{formatCount(point.sandboxReused)}</td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      </details>
    </>
  );
}
