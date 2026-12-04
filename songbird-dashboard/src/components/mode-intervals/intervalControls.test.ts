import { describe, expect, it } from 'vitest';
import { intervalReadout, intervalsForSave, parseIntervalMinutes } from './intervalControls';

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
