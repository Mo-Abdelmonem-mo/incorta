import { describe, expect, it } from 'vitest';
import { formatCompact, formatCount, formatDuration, formatDurationShort, formatUsd, MISSING, parseUsd, usdInputValue } from './format';

describe('amounts in millionths of a dollar', () => {
  it('shows cents from a dollar up and four decimals below it', () => {
    expect(formatUsd(500_000_000)).toBe('$500.00');
    expect(formatUsd(1_234_567_890)).toBe('$1,234.57');
    expect(formatUsd(500_000)).toBe('$0.5000');
    expect(formatUsd(7000)).toBe('$0.0070');
    expect(formatUsd(94)).toBe('< $0.0001');
    expect(formatUsd(0)).toBe('$0.00');
  });

  it('shows a dash, never a zero, for an amount that is not known', () => {
    expect(formatUsd(null)).toBe(MISSING);
    expect(formatUsd(undefined)).toBe(MISSING);
    expect(formatUsd(Number.NaN)).toBe(MISSING);
  });

  it('reads what a person types without rounding errors', () => {
    expect(parseUsd('500')).toBe(500_000_000);
    expect(parseUsd('0.5')).toBe(500_000);
    expect(parseUsd(' $0.07 ')).toBe(70_000);
    expect(parseUsd('0.000001')).toBe(1);
    expect(parseUsd('1.1')).toBe(1_100_000);
    for (const text of ['', 'abc', '-1', '1.0000001', '1,5', '1e3']) expect(parseUsd(text)).toBeUndefined();
  });

  it('writes an amount back into a field as it would be typed', () => {
    expect(usdInputValue(500_000_000)).toBe('500');
    expect(usdInputValue(500_000)).toBe('0.5');
    expect(usdInputValue(1)).toBe('0.000001');
    expect(usdInputValue(0)).toBe('0');
    for (const micro of [0, 1, 94, 500_000, 1_100_000, 123_456_789]) expect(parseUsd(usdInputValue(micro))).toBe(micro);
  });
});

describe('durations', () => {
  it('uses the unit that fits', () => {
    expect(formatDuration(0)).toBe('0 ms');
    expect(formatDuration(850)).toBe('850 ms');
    expect(formatDuration(1234)).toBe('1.2 s');
    expect(formatDuration(59_900)).toBe('59.9 s');
    expect(formatDuration(59_990)).toBe('1 m 00 s');
    expect(formatDuration(184_000)).toBe('3 m 04 s');
    expect(formatDuration(3_720_000)).toBe('1 h 02 m');
  });

  it('shows a dash for a duration that was not measured', () => {
    expect(formatDuration(null)).toBe(MISSING);
    expect(formatDuration(undefined)).toBe(MISSING);
  });
});

describe('counts', () => {
  it('groups thousands and shows a dash for a missing count', () => {
    expect(formatCount(1234567)).toBe('1,234,567');
    expect(formatCount(0)).toBe('0');
    expect(formatCount(null)).toBe(MISSING);
  });
});

describe('figures inside a line of text', () => {
  it('keeps the number and its unit together', () => {
    expect([850, 4200, 72_000, 3_720_000].map(formatDurationShort)).toEqual(['850ms', '4.2s', '1m 12s', '1h 02m']);
    expect(formatDurationShort(null)).toBe(MISSING);
  });

  it('shortens a large count', () => {
    expect([0, 950, 48_200, 1_250_000].map(formatCompact)).toEqual(['0', '950', '48.2k', '1.3M']);
    expect(formatCompact(null)).toBe(MISSING);
  });
});
