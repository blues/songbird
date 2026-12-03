/**
 * Client-side alert copy and device labels.
 *
 * Ingest stores firmware alert.qo fields as-is: `type`, `value`, `threshold`,
 * and a `message` the device already formatted in Celsius (`api-ingest`
 * `storeAlert`). There is no separate metric column; `type` names the metric.
 * GPS alerts and ingest low-battery alerts omit `value` or `threshold` and
 * keep `message`. Firmware `low_battery` notes do send both numbers, and the
 * message is the instruction "Battery voltage low. Charge now." The numbers
 * are shown in volts and that instruction is kept.
 *
 * Pressure is hPa, the same unit as the telemetry charts and `formatPressure`.
 * A `pressure_change` `value` is the absolute reading and `threshold` is a
 * delta in that unit, not a level to compare against, so the threshold is
 * labeled as a change ("10 hPa change"). A firmware sentence that already
 * says hPa is kept. Activity rows replace it with "Pressure change alert:
 * 892.9", which has no unit, so that label is rebuilt from the numbers.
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

const FIRMWARE_CHARGE_NOW = /charge now/i;

/**
 * Firmware low-battery notes carry volts in `value`/`threshold` and an
 * instruction in `message`. Rebuilding the sentence must keep "Charge now."
 * Ingest notes usually have a voltage and no threshold; their message names
 * shutdown versus restart and is kept. Voltage is never converted.
 */
function formatLowBattery(alert: AlertMessageInput, stored: string): FormattedAlert {
  const value = alert.value;
  const threshold = alert.threshold;
  const label = (reading: number, places: number) => `${reading.toFixed(places)}V`;

  if (!finite(value) || !finite(threshold)) {
    return {
      message: stored,
      valueLabel: finite(value) ? label(value, 2) : undefined,
      thresholdLabel: finite(threshold) ? label(threshold, 2) : undefined,
    };
  }

  const places = decimalPlaces(value, threshold, 2);
  const valueText = label(value, places);
  const thresholdText = label(threshold, places);
  const rebuilt = sentence(
    'Battery voltage',
    valueText,
    thresholdText,
    comparisonWord('low', value, threshold),
  );
  // Activity rows replace the firmware sentence with "Low battery alert: 3.2".
  // That label has neither the threshold nor the charge instruction, so the
  // comparison is an improvement. Any other stored sentence (ingest shutdown
  // or restart text) is kept.
  const genericActivityLabel = /^low battery alert\b/i.test(stored);
  let message = rebuilt;
  if (FIRMWARE_CHARGE_NOW.test(stored)) {
    message = `${rebuilt}. Charge now.`;
  } else if (stored && !genericActivityLabel) {
    message = stored;
  }

  return {
    message,
    valueLabel: valueText,
    thresholdLabel: thresholdText,
  };
}

/** Activity copy is "Pressure change alert" or "Pressure change alert: 892.9". */
const GENERIC_PRESSURE_ACTIVITY = /^pressure change alert\b/i;

/**
 * Whole deltas stay whole ("10"). A fractional delta keeps up to two decimals
 * ("2.5", "2.25") so it does not pick up the absolute reading's trailing zero.
 */
function formatPressureDelta(value: number): string {
  const text = value.toFixed(2);
  return text.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
}

/**
 * `value` is the current pressure. `threshold` is the configured trip delta
 * (pressureAlertDelta), not the measured change, which the note does not carry.
 * Firmware fires on a strict greater-than, so the sentence says "more than".
 */
function formatPressureChange(alert: AlertMessageInput, stored: string): FormattedAlert {
  const value = alert.value;
  const threshold = alert.threshold;
  const hasValue = finite(value);
  const hasThreshold = finite(threshold);
  const valueLabel = hasValue ? `${value.toFixed(2)} hPa` : undefined;
  const deltaText = hasThreshold ? formatPressureDelta(threshold) : undefined;
  const thresholdLabel = deltaText !== undefined ? `${deltaText} hPa change` : undefined;

  const genericActivity = GENERIC_PRESSURE_ACTIVITY.test(stored);
  const missingUnit = !/\bhPa\b/.test(stored);
  let message = stored;
  if (hasValue && hasThreshold && (genericActivity || missingUnit)) {
    message = `Pressure ${valueLabel} changed by more than ${deltaText} hPa`;
  } else if (hasValue && (genericActivity || stored.length === 0)) {
    message = `Pressure ${valueLabel}`;
  }

  return { message, valueLabel, thresholdLabel };
}

/**
 * Build the sentence from `type`, `value`, and `threshold`.
 * Any alert missing a number falls back to `message`.
 */
export function formatAlert(
  alert: AlertMessageInput,
  unit: TemperatureUnit = 'C',
): FormattedAlert {
  const stored = alert.message?.trim() ?? '';
  if (alert.type === 'low_battery') {
    return formatLowBattery(alert, stored);
  }
  if (alert.type === 'pressure_change') {
    return formatPressureChange(alert, stored);
  }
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
 * Uid lookup, then serial. The device list does not include
 * `device_uid_history` (only the single-device response does). After a
 * Notecard swap the alert still carries the old uid and the stable serial,
 * which is enough to find the current row. History entries are still honored
 * when a caller has them.
 */
function deviceForAlert(
  alert: { device_uid: string; serial_number?: string },
  index: ReadonlyMap<string, AlertDeviceSource>,
): AlertDeviceSource | undefined {
  const byUid = index.get(alert.device_uid);
  if (byUid) return byUid;

  const serial = usableSerial(alert.serial_number);
  if (!serial) return undefined;
  for (const device of index.values()) {
    if (usableSerial(device.serial_number) === serial) return device;
  }
  return undefined;
}

/**
 * Resolve a display name from the device list.
 *
 * `index` undefined means the list has not loaded yet: a real serial on the
 * alert is shown so the card does not flash a shortened uid. With `pending`,
 * an alert that has no usable serial stays blank until the list settles,
 * instead of showing the uid and then replacing it with the device name.
 * Once the list is in hand, a uid with no device row is an orphan.
 */
export function resolveAlertDevice(
  alert: { device_uid: string; serial_number?: string },
  index: ReadonlyMap<string, AlertDeviceSource> | undefined,
  options?: { pending?: boolean },
): AlertDeviceLabel {
  if (!index) {
    const serial = usableSerial(alert.serial_number);
    if (serial) {
      return { label: serial, serialNumber: serial, known: true };
    }
    if (options?.pending) {
      return { label: '', known: false };
    }
    return orphanLabel(alert.device_uid);
  }

  const device = deviceForAlert(alert, index);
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
