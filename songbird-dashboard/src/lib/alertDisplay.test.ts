import { describe, expect, it } from 'vitest';
import {
  devicesByUid,
  displayDeviceName,
  formatAlert,
  formatActivityAlertMessage,
  formatAlertMessage,
  resolveAlertDevice,
} from './alertDisplay';

const STORED = 'Temperature 22.0C exceeds 22.0C threshold';

describe('formatAlertMessage', () => {
  it('converts a high-temperature alert to the preferred Fahrenheit unit', () => {
    expect(
      formatAlertMessage(
        { type: 'temp_high', value: 22, threshold: 20, message: STORED },
        'F',
      ),
    ).toBe('Temperature 71.6°F exceeds 68.0°F threshold');
  });

  it('keeps Celsius when that is the preferred unit', () => {
    expect(
      formatAlertMessage(
        { type: 'temp_high', value: 22, threshold: 20, message: STORED },
        'C',
      ),
    ).toBe('Temperature 22.0°C exceeds 20.0°C threshold');
  });

  it('words a low-temperature alert in Fahrenheit', () => {
    expect(
      formatAlertMessage(
        { type: 'temp_low', value: 0, threshold: 5, message: 'Temperature 0.0C below 5.0C threshold' },
        'F',
      ),
    ).toBe('Temperature 32.0°F below 41.0°F threshold');
  });

  it('says reached when the stored value equals the threshold', () => {
    expect(
      formatAlertMessage(
        { type: 'temp_high', value: 22, threshold: 22, message: STORED },
        'C',
      ),
    ).toBe('Temperature 22.0°C reached 22.0°C threshold');
    expect(
      formatAlertMessage(
        { type: 'temp_high', value: 22, threshold: 22, message: STORED },
        'F',
      ),
    ).toBe('Temperature 71.6°F reached 71.6°F threshold');
  });

  it('shows one more decimal when one-decimal rounding hides a real difference', () => {
    // Firmware fires temp_high only when value > threshold, then prints %.1f.
    // 22.04 and 22.00 both render as 22.0, which is the "exceeds itself" sentence.
    expect(
      formatAlertMessage(
        { type: 'temp_high', value: 22.04, threshold: 22, message: STORED },
        'C',
      ),
    ).toBe('Temperature 22.04°C exceeds 22.00°C threshold');
  });

  it('formats humidity from the same fields without converting temperature', () => {
    expect(
      formatAlertMessage(
        { type: 'humidity_high', value: 90, threshold: 80, message: 'Humidity 90.0% exceeds 80.0% threshold' },
        'F',
      ),
    ).toBe('Humidity 90.0% exceeds 80.0% threshold');
    expect(
      formatAlertMessage(
        { type: 'humidity_low', value: 10, threshold: 20, message: 'Humidity 10.0% below 20.0% threshold' },
        'F',
      ),
    ).toBe('Humidity 10.0% below 20.0% threshold');
  });

  it('falls back to the stored message when value or threshold is missing', () => {
    expect(
      formatAlertMessage({ type: 'temp_high', message: STORED }, 'F'),
    ).toBe(STORED);
    expect(
      formatAlertMessage(
        { type: 'temp_high', value: 22, message: STORED },
        'F',
      ),
    ).toBe(STORED);
    expect(
      formatAlertMessage(
        { type: 'gps_no_sat', message: 'Unable to obtain GPS location' },
        'F',
      ),
    ).toBe('Unable to obtain GPS location');
  });

  it('labels a pressure reading in hPa and the threshold as a change', () => {
    // 892.89 hPa is an absolute reading. 10 is the delta that tripped the
    // alert, not a pressure of 10 hPa. Fahrenheit must not convert either.
    const message = 'Pressure changed significantly to 892.9 hPa';
    expect(
      formatAlert(
        { type: 'pressure_change', value: 892.89, threshold: 10, message },
        'F',
      ),
    ).toEqual({
      message,
      valueLabel: '892.89 hPa',
      thresholdLabel: '10 hPa change',
    });
  });

  it('keeps a fractional pressure delta from looking like a whole number of hPa', () => {
    expect(
      formatAlert(
        {
          type: 'pressure_change',
          value: 1004.5,
          threshold: 2.5,
          message: 'Pressure changed significantly to 1004.5 hPa',
        },
        'C',
      ).thresholdLabel,
    ).toBe('2.5 hPa change');
  });

  it('rebuilds a unitless pressure activity label from the stored numbers', () => {
    expect(
      formatActivityAlertMessage(
        {
          type: 'alert',
          message: 'Pressure change alert: 892.9',
          data: { alert_type: 'pressure_change', value: 892.89, threshold: 10 },
        },
        'F',
      ),
    ).toBe('Pressure 892.89 hPa changed by more than 10 hPa');
  });

  it('keeps an ingest battery message that has a voltage but no threshold', () => {
    const message = 'Device shut down due to low battery (2.80V)';
    expect(formatAlert({ type: 'low_battery', value: 2.8, message }, 'F')).toEqual({
      message,
      valueLabel: '2.80V',
      thresholdLabel: undefined,
    });
  });

  it('formats firmware low battery in volts and keeps the charge instruction', () => {
    // 3.2°C would be 37.8°F. Voltage is not a temperature.
    expect(
      formatAlertMessage(
        {
          type: 'low_battery',
          value: 3.2,
          threshold: 3.4,
          message: 'Battery voltage low. Charge now.',
        },
        'F',
      ),
    ).toBe('Battery voltage 3.20V below 3.40V threshold. Charge now.');
  });

  it('rebuilds a generic activity low-battery label from the stored numbers', () => {
    expect(
      formatActivityAlertMessage(
        {
          type: 'alert',
          message: 'Low battery alert: 3.2',
          data: { alert_type: 'low_battery', value: 3.2, threshold: 3.4 },
        },
        'C',
      ),
    ).toBe('Battery voltage 3.20V below 3.40V threshold');
  });
});

describe('resolveAlertDevice', () => {
  const index = devicesByUid([
    {
      device_uid: 'dev:868531061598350',
      name: 'Lobby Kit',
      serial_number: 'songbird-14',
    },
    {
      device_uid: 'dev:111',
      serial_number: 'songbird-02',
    },
    {
      device_uid: 'dev:new',
      name: 'Swapped Kit',
      serial_number: 'songbird-20',
      device_uid_history: ['dev:old'],
    },
  ]);

  it('uses the device name looked up by device_uid', () => {
    expect(
      resolveAlertDevice({ device_uid: 'dev:868531061598350', serial_number: 'dev:868531061598350' }, index),
    ).toEqual({
      label: 'Lobby Kit',
      serialNumber: 'songbird-14',
      known: true,
    });
  });

  it('uses the serial when the device has no name', () => {
    expect(resolveAlertDevice({ device_uid: 'dev:111' }, index)).toEqual({
      label: 'songbird-02',
      serialNumber: 'songbird-02',
      known: true,
    });
  });

  it('resolves a previous notecard uid to the current device', () => {
    expect(resolveAlertDevice({ device_uid: 'dev:old' }, index).label).toBe('Swapped Kit');
  });

  it('resolves a swapped notecard by serial when the list has no uid history', () => {
    const list = devicesByUid([
      {
        device_uid: 'dev:new',
        name: 'Swapped Kit',
        serial_number: 'songbird-20',
      },
    ]);
    expect(
      resolveAlertDevice({ device_uid: 'dev:old', serial_number: 'songbird-20' }, list),
    ).toEqual({
      label: 'Swapped Kit',
      serialNumber: 'songbird-20',
      known: true,
    });
  });

  it('shortens an orphan uid and keeps the full uid for a tooltip', () => {
    expect(
      resolveAlertDevice(
        { device_uid: 'dev:868531061598350', serial_number: 'dev:868531061598350' },
        devicesByUid([]),
      ),
    ).toEqual({
      label: '...61598350',
      title: 'dev:868531061598350',
      known: false,
    });
  });

  it('shows a serial already on the alert while the device list is still loading', () => {
    expect(
      resolveAlertDevice({ device_uid: 'dev:1', serial_number: 'sb-01' }, undefined, { pending: true }),
    ).toEqual({
      label: 'sb-01',
      serialNumber: 'sb-01',
      known: true,
    });
  });

  it('does not shorten a uid while the device list is still loading', () => {
    expect(
      resolveAlertDevice(
        { device_uid: 'dev:868531061598350', serial_number: 'dev:868531061598350' },
        undefined,
        { pending: true },
      ),
    ).toEqual({ label: '', known: false });
  });
});

describe('displayDeviceName', () => {
  it('shortens a raw device uid and exposes the full uid as the tooltip', () => {
    expect(displayDeviceName('dev:868531061598350', 'dev:868531061598350')).toEqual({
      label: '...61598350',
      title: 'dev:868531061598350',
    });
  });

  it('keeps a resolved name', () => {
    expect(displayDeviceName('Lobby Kit', 'dev:868531061598350')).toEqual({
      label: 'Lobby Kit',
    });
  });
});
