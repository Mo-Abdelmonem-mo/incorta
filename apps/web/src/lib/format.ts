/** Shown wherever a value was not measured or not reported. Never a zero. */
export const MISSING = '\u2014';

const WHOLE = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const DOLLARS = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const CENTS = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 4, maximumFractionDigits: 4 });

/**
 * An amount in millionths of a US dollar. A dollar or more has cents; less than a dollar has
 * four decimals, because one turn usually costs a fraction of a cent.
 */
export function formatUsd(microUsd: number | null | undefined): string {
  if (microUsd === null || microUsd === undefined || !Number.isFinite(microUsd)) return MISSING;
  const usd = microUsd / 1_000_000;
  if (usd === 0) return '$0.00';
  if (Math.abs(usd) >= 1) return DOLLARS.format(usd);
  if (Math.abs(usd) < 0.0001) return usd > 0 ? '< $0.0001' : '> -$0.0001';
  return CENTS.format(usd);
}

/** Milliseconds as "850 ms", "1.2 s", "3 m 04 s" or "1 h 02 m". */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return MISSING;
  const value = Math.max(0, ms);
  if (value < 1000) return `${Math.round(value)} ms`;
  if (value < 59_950) return `${(value / 1000).toFixed(1)} s`;
  const seconds = Math.round(value / 1000);
  const pad = (part: number): string => String(part).padStart(2, '0');
  if (seconds < 3600) return `${Math.floor(seconds / 60)} m ${pad(seconds % 60)} s`;
  return `${Math.floor(seconds / 3600)} h ${pad(Math.floor((seconds % 3600) / 60))} m`;
}

/** The same without the space before a unit, for a line of text: "4.2s", "1m 12s". */
export const formatDurationShort = (ms: number | null | undefined): string => formatDuration(ms).replace(/(\d) (?=[a-z])/g, '$1');

/** A whole number of seconds as a duration, for limits. */
export const formatSeconds = (seconds: number): string => formatDuration(seconds * 1000);

export function formatCount(count: number | null | undefined): string {
  if (count === null || count === undefined || !Number.isFinite(count)) return MISSING;
  return WHOLE.format(count);
}

const COMPACT = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

/** A count short enough for a line of text: "950", "48.2k", "1.3M". */
export function formatCompact(count: number | null | undefined): string {
  if (count === null || count === undefined || !Number.isFinite(count)) return MISSING;
  return COMPACT.format(count).replace('K', 'k');
}

const DATE_TIME = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

/** A timestamp in the viewer's time zone, to the second. */
export function formatDateTime(iso: string | null | undefined): string {
  if (iso === null || iso === undefined) return MISSING;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? MISSING : DATE_TIME.format(date);
}

/** A US-dollar amount typed by a person, as millionths of a dollar. Undefined when it is not an amount. */
export function parseUsd(text: string): number | undefined {
  const match = /^\$?\s*(\d{1,9})(?:\.(\d{1,6}))?$/.exec(text.trim());
  if (match?.[1] === undefined) return undefined;
  return Number(match[1]) * 1_000_000 + Number((match[2] ?? '').padEnd(6, '0'));
}

/** Millionths of a dollar as a plain decimal for a form field: "500", "0.5", "0.000001". */
export function usdInputValue(microUsd: number): string {
  const whole = Math.trunc(microUsd / 1_000_000);
  const fraction = String(Math.round(microUsd % 1_000_000)).padStart(6, '0').replace(/0+$/, '');
  return fraction === '' ? String(whole) : `${whole}.${fraction}`;
}
