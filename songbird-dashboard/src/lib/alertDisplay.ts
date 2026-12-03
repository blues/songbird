/**
 * Client-side alert copy and device labels.
 *
 * Ingest stores firmware alert.qo fields as-is: `type`, `value`, `threshold`,
 * and a `message` the device already formatted in Celsius (`api-ingest`
 * `storeAlert`). There is no separate metric column; `type` names the metric.
 * GPS and some battery alerts omit `value` or `threshold` and keep only
 * `message`.
 *
 * Firmware raises temperature and humidity with a strict inequality
 * (`value > threshold` for high, `value < threshold` for low) and prints both
 * numbers with `%.1f`. An equal pair does not trip those checks. The
 * "22.0 exceeds 22.0" sentence is that one-decimal rounding, not a `>=`
 * comparison. Numeric equality is worded "reached". A one-decimal tie that
 * is not a numeric tie gains one more decimal so the inequality stays visible.
 */

import { convertTemperature, truncateDeviceUid } from '@/utils/formatters';

export type TemperatureUnit = 'C' | 'F';

export interface AlertMessageInput {
  type?: string;
  value?: number;
  threshold?: number;
  message?: string;
}

export interface FormattedAlert {
  message: string;
  valueLabel?: string;
  thresholdLabel?: string;
}

export interface AlertDeviceSource {
  device_uid: string;
  serial_number?: string;
  name?: string;
  device_uid_history?: string[];
}

export interface AlertDeviceLabel {
  label: string;
  /** Full device uid for an orphan, shown as a tooltip on the shortened label. */
  title?: string;
  serialNumber?: string;
  known: boolean;
}

type ComparisonWord = 'exceeds' | 'below' | 'reached';
type ComparisonDirection = 'high' | 'low';

interface ComparableAlert {
  metric: string;
  direction: ComparisonDirection;
  places: number;
  suffix: (unit: TemperatureUnit) => string;
  convert: (value: number, unit: TemperatureUnit) => number;
}

const COMPARABLE: Record<string, ComparableAlert> = {
  temp_high: {
    metric: 'Temperature',
    direction: 'high',
    places: 1,
    suffix: (unit) => `°${unit}`,
    convert: (value, unit) => convertTemperature(value, unit) ?? value,
  },
  temp_low: {
    metric: 'Temperature',
    direction: 'low',
    places: 1,
    suffix: (unit) => `°${unit}`,
    convert: (value, unit) => convertTemperature(value, unit) ?? value,
  },
  humidity_high: {
    metric: 'Humidity',
    direction: 'high',
    places: 1,
    suffix: () => '%',
    convert: (value) => value,
  },
  humidity_low: {
    metric: 'Humidity',
    direction: 'low',
    places: 1,
    suffix: () => '%',
    convert: (value) => value,
  },
  low_battery: {
    metric: 'Battery voltage',
    direction: 'low',
    places: 2,
    suffix: () => 'V',
    convert: (value) => value,
  },
};

function finite(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function comparisonWord(
  direction: ComparisonDirection,
  value: number,
  threshold: number,
): ComparisonWord {
  if (value === threshold) return 'reached';
  if (direction === 'high') return value > threshold ? 'exceeds' : 'below';
  return value < threshold ? 'below' : 'exceeds';
}

/**
 * One decimal by default (two for voltage). If that rounding hides a real
 * difference, add one decimal at a time until the two readings differ.
 */
function decimalPlaces(value: number, threshold: number, start: number): number {
  let places = start;
  while (
    places < start + 3 &&
    value !== threshold &&
    value.toFixed(places) === threshold.toFixed(places)
  ) {
    places += 1;
  }
  return places;
}

function sentence(
  metric: string,
  valueText: string,
  thresholdText: string,
  word: ComparisonWord,
): string {
  if (word === 'reached') {
    return `${metric} ${valueText} reached ${thresholdText} threshold`;
  }
  if (word === 'below') {
    return `${metric} ${valueText} below ${thresholdText} threshold`;
  }
  return `${metric} ${valueText} exceeds ${thresholdText} threshold`;
}

/**
 * Build the sentence from `type`, `value`, and `threshold`.
 * Pressure alerts store the current pressure in `value` and a delta in
 * `threshold`, so those two numbers are not a level comparison; the stored
 * message is kept. Any alert missing a number falls back to `message`.
 */
export function formatAlert(
  alert: AlertMessageInput,
  unit: TemperatureUnit = 'C',
): FormattedAlert {
  const stored = alert.message?.trim() ?? '';
  const spec = alert.type ? COMPARABLE[alert.type] : undefined;
  const value = alert.value;
  const threshold = alert.threshold;
  const hasValue = finite(value);
  const hasThreshold = finite(threshold);

  if (!spec || !hasValue || !hasThreshold) {
    // Keep the previous raw readings. Converting only one of them would
    // disagree with the stored Celsius sentence we are falling back to.
    return {
      message: stored,
      valueLabel: hasValue ? value.toFixed(2) : undefined,
      thresholdLabel: hasThreshold ? String(threshold) : undefined,
    };
  }

  const displayValue = spec.convert(value, unit);
  const displayThreshold = spec.convert(threshold, unit);
  const places = decimalPlaces(displayValue, displayThreshold, spec.places);
  const valueText = `${displayValue.toFixed(places)}${spec.suffix(unit)}`;
  const thresholdText = `${displayThreshold.toFixed(places)}${spec.suffix(unit)}`;
  const word = comparisonWord(spec.direction, value, threshold);

  return {
    message: sentence(spec.metric, valueText, thresholdText, word),
    valueLabel: valueText,
    thresholdLabel: thresholdText,
  };
}

export function formatAlertMessage(
  alert: AlertMessageInput,
  unit: TemperatureUnit = 'C',
): string {
  return formatAlert(alert, unit).message;
}

/** Activity rows carry the alert fields under `data`, not on the item itself. */
export function formatActivityAlertMessage(
  item: {
    type: string;
    message: string;
    data?: Record<string, unknown>;
  },
  unit: TemperatureUnit = 'C',
): string {
  if (item.type !== 'alert') return item.message;
  const data = item.data;
  return formatAlertMessage(
    {
      type: typeof data?.alert_type === 'string' ? data.alert_type : undefined,
      value: typeof data?.value === 'number' ? data.value : undefined,
      threshold: typeof data?.threshold === 'number' ? data.threshold : undefined,
      message: item.message,
    },
    unit,
  );
}

function orphanLabel(deviceUid: string): AlertDeviceLabel {
  return {
    label: truncateDeviceUid(deviceUid),
    title: deviceUid,
    known: false,
  };
}

/** A serial the device page can open. Raw uids and the ingest placeholder are not. */
export function usableSerial(serial?: string): string | undefined {
  if (!serial) return undefined;
  const trimmed = serial.trim();
  if (!trimmed || trimmed.toLowerCase() === 'unknown' || trimmed.startsWith('dev:')) {
    return undefined;
  }
  return trimmed;
}

/**
 * Index devices by current uid, then by any previous uid. The current uid
 * wins when a history entry collides with another device's live uid.
 */
export function devicesByUid(
  devices: readonly AlertDeviceSource[],
): Map<string, AlertDeviceSource> {
  const map = new Map<string, AlertDeviceSource>();
  for (const device of devices) {
    for (const uid of device.device_uid_history ?? []) {
      if (uid && !map.has(uid)) map.set(uid, device);
    }
  }
  for (const device of devices) {
    if (device.device_uid) map.set(device.device_uid, device);
  }
  return map;
}

/**
 * Resolve a display name from the device list.
 *
 * `index` undefined means the list has not loaded yet: a real serial on the
 * alert is shown so the card does not flash a shortened uid. Once the list
 * is in hand, a uid with no device row is an orphan.
 */
export function resolveAlertDevice(
  alert: { device_uid: string; serial_number?: string },
  index: ReadonlyMap<string, AlertDeviceSource> | undefined,
): AlertDeviceLabel {
  if (!index) {
    const serial = usableSerial(alert.serial_number);
    if (serial) {
      return { label: serial, serialNumber: serial, known: true };
    }
    return orphanLabel(alert.device_uid);
  }

  const device = index.get(alert.device_uid);
  if (!device) return orphanLabel(alert.device_uid);

  const serial = usableSerial(device.serial_number);
  const name = device.name?.trim();
  if (name || serial) {
    return {
      label: name || serial || truncateDeviceUid(alert.device_uid),
      serialNumber: serial,
      known: Boolean(serial),
    };
  }
  return orphanLabel(alert.device_uid);
}

/** Activity feed name. A label that is the raw uid is shortened, with the full uid as the tooltip. */
export function displayDeviceName(
  name: string | undefined,
  deviceUid: string,
): { label: string; title?: string } {
  const trimmed = name?.trim();
  if (trimmed && trimmed !== deviceUid && !trimmed.startsWith('dev:')) {
    return { label: trimmed };
  }
  return { label: truncateDeviceUid(deviceUid), title: deviceUid };
}
