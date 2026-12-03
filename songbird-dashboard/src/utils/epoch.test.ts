import { describe, expect, it } from 'vitest';
import { toEpochMs } from './epoch';

describe('toEpochMs', () => {
  it('returns null for null, blank, and non-numeric garbage', () => {
    expect(toEpochMs(null)).toBeNull();
    expect(toEpochMs(undefined)).toBeNull();
    expect(toEpochMs('')).toBeNull();
    expect(toEpochMs('   ')).toBeNull();
    expect(toEpochMs('not-a-date')).toBeNull();
    expect(toEpochMs(Number.NaN)).toBeNull();
    expect(toEpochMs(Number.POSITIVE_INFINITY)).toBeNull();
  });

  it('treats zero as the epoch in either unit', () => {
    expect(toEpochMs(0)).toBe(0);
    expect(toEpochMs('0')).toBe(0);
  });

  it('treats a small positive number as unix seconds', () => {
    expect(toEpochMs(60)).toBe(60_000);
    expect(toEpochMs('60')).toBe(60_000);
  });

  it('agrees on a future instant in seconds and milliseconds', () => {
    const seconds = 4_102_444_800; // 2100-01-01T00:00:00.000Z
    expect(toEpochMs(seconds)).toBe(Date.parse('2100-01-01T00:00:00.000Z'));
    expect(toEpochMs(seconds * 1000)).toBe(Date.parse('2100-01-01T00:00:00.000Z'));
    expect(toEpochMs(String(seconds))).toBe(seconds * 1000);
    expect(toEpochMs('2100-01-01T00:00:00.000Z')).toBe(seconds * 1000);
  });

  it('agrees on a present-day instant in seconds and milliseconds', () => {
    const seconds = 1_700_000_000;
    expect(toEpochMs(seconds)).toBe(seconds * 1000);
    expect(toEpochMs(seconds * 1000)).toBe(seconds * 1000);
  });
});
