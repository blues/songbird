import { describe, expect, it } from 'vitest';
import {
  GPS_DISABLED_MODE_REASON,
  GPS_DISABLED_PERMISSION_REASON,
  SYNC_DISABLED_MODE_REASON,
  SYNC_DISABLED_PERMISSION_REASON,
  gpsDisabledReason,
  intervalReadout,
  intervalsForSave,
  operatingModeLabel,
  parseIntervalMinutes,
  syncDisabledReason,
} from './intervalControls';

describe('parseIntervalMinutes', () => {
  it.each([
    [undefined, null],
    [null, null],
    ['', null],
    ['   ', null],
    [0, null],
    ['0', null],
    [-1, null],
    ['-4', null],
    ['15x', null],
    ['15.5', null],
    [15.5, null],
    [Number.NaN, null],
    [Number.POSITIVE_INFINITY, null],
    [true, null],
    [{}, null],
    [1, 1],
    [15, 15],
    [1440, 1440],
    [1441, 1440],
    [5000, 1440],
    ['15', 15],
    [' 15 ', 15],
    ['+20', 20],
    ['+1441', 1440],
  ] as const)('parses %j as %s', (value, expected) => {
    expect(parseIntervalMinutes(value)).toBe(expected);
  });

  it('labels unset values as the legacy schedule and caps the readout', () => {
    expect(intervalReadout(undefined)).toBe('Legacy');
    expect(intervalReadout(0)).toBe('Legacy');
    expect(intervalReadout('nope')).toBe('Legacy');
    expect(intervalReadout(12)).toBe('12 min');
    expect(intervalReadout(2000)).toBe('1440 min');
  });
});

describe('intervalsForSave', () => {
  it('sends nothing for a gated device', () => {
    expect(intervalsForSave({
      enabled: false,
      mode: 'transit',
      gps: 5,
      sync: 15,
      respectMode: true,
    })).toEqual({});
  });

  it('sends only the interval the selected mode applies', () => {
    expect(intervalsForSave({
      enabled: true,
      mode: 'transit',
      gps: 5,
      sync: 15,
      respectMode: true,
    })).toEqual({ gps_interval_min: 5, sync_interval_min: 15 });

    expect(intervalsForSave({
      enabled: true,
      mode: 'storage',
      gps: 5,
      sync: 30,
      respectMode: true,
    })).toEqual({ sync_interval_min: 30 });

    expect(intervalsForSave({
      enabled: true,
      mode: 'demo',
      gps: 5,
      sync: 15,
      respectMode: true,
    })).toEqual({});

    expect(intervalsForSave({
      enabled: true,
      mode: 'sleep',
      gps: 5,
      sync: 15,
      respectMode: true,
    })).toEqual({});
  });

  it('omits unset, zero, and non-numeric values and caps above 1440', () => {
    expect(intervalsForSave({
      enabled: true,
      mode: 'transit',
      gps: 0,
      sync: '15x',
      respectMode: true,
    })).toEqual({});

    expect(intervalsForSave({
      enabled: true,
      mode: 'transit',
      gps: 2000,
      sync: undefined,
      respectMode: true,
    })).toEqual({ gps_interval_min: 1440 });
  });

  it('names why a device slider is disabled and hides fixed minutes once intervals are editable', () => {
    expect(gpsDisabledReason('demo', true)).toBe(GPS_DISABLED_MODE_REASON);
    expect(syncDisabledReason('demo', true)).toBe(SYNC_DISABLED_MODE_REASON);
    expect(gpsDisabledReason('storage', true)).toBe(GPS_DISABLED_MODE_REASON);
    expect(syncDisabledReason('storage', true)).toBeNull();
    expect(gpsDisabledReason('transit', true)).toBeNull();
    expect(syncDisabledReason('transit', true)).toBeNull();
    expect(gpsDisabledReason('sleep', true)).toBe(GPS_DISABLED_MODE_REASON);
    expect(syncDisabledReason('sleep', true)).toBe(SYNC_DISABLED_MODE_REASON);
    expect(gpsDisabledReason('transit', false)).toBe(GPS_DISABLED_PERMISSION_REASON);
    expect(syncDisabledReason('transit', false)).toBe(SYNC_DISABLED_PERMISSION_REASON);

    expect(operatingModeLabel('transit', false)).toContain('15 min sync');
    expect(operatingModeLabel('storage', false)).toContain('60 min sync');
    expect(operatingModeLabel('transit', true)).not.toContain('15 min');
    expect(operatingModeLabel('storage', true)).not.toContain('60 min');
    expect(operatingModeLabel('demo', true)).toContain('instant sync');
  });

  it('sends every valid fleet value even when the default mode does not apply it', () => {
    expect(intervalsForSave({
      enabled: true,
      mode: 'demo',
      gps: 5,
      sync: 15,
      respectMode: false,
    })).toEqual({ gps_interval_min: 5, sync_interval_min: 15 });

    expect(intervalsForSave({
      enabled: true,
      mode: 'sleep',
      gps: 0,
      sync: 'soon',
      respectMode: false,
    })).toEqual({});
  });
});
