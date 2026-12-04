/**
 * GPS and sync interval values the 1.7.18+ firmware will honor.
 *
 * Unset, 0, negative, and non-numeric values mean the legacy per-mode
 * schedule, so they are not sent. Values above 1440 are capped, matching
 * `envParseIntervalMin`. GPS applies only in transit. Sync applies in
 * transit and storage.
 */

export const INTERVAL_MIN_MINUTES = 1;
export const INTERVAL_MAX_MINUTES = 1440;

/** Thumb position when the stored value is the legacy schedule. 1 minute is the transit 60-second GPS fix. */
export const LEGACY_GPS_SLIDER_MINUTES = 1;
/** Thumb position when sync is unset. Transit legacy inbound is 15 minutes. */
export const LEGACY_SYNC_SLIDER_MINUTES = 15;

export const CUSTOM_INTERVALS_FIRMWARE_NOTE =
  'Custom intervals need firmware 1.7.18 or newer.';

export const FLEET_INTERVALS_FIRMWARE_NOTE =
  'Applies only to devices on firmware 1.7.18 or newer; older units use the fixed per-mode schedule.';

export function gpsIntervalApplies(mode: string | null | undefined): boolean {
  return mode === 'transit';
}

export function syncIntervalApplies(mode: string | null | undefined): boolean {
  return mode === 'transit' || mode === 'storage';
}

/**
 * A minute count the firmware would apply, or null for the legacy schedule.
 * Non-integers are rejected (`"15x"` and `15.5` are not whole minutes).
 * Values above 1440 are capped.
 */
export function parseIntervalMinutes(value: unknown): number | null {
  const parsed = wholeMinutes(value);
  if (parsed === null || parsed < INTERVAL_MIN_MINUTES) return null;
  if (parsed > INTERVAL_MAX_MINUTES) return INTERVAL_MAX_MINUTES;
  return parsed;
}

export function intervalReadout(value: unknown): string {
  const minutes = parseIntervalMinutes(value);
  return minutes === null ? 'Legacy' : `${minutes} min`;
}

export function intervalSliderMinutes(value: unknown, fallback: number): number {
  return parseIntervalMinutes(value) ?? fallback;
}

export interface IntervalSaveInput {
  /** False when this device's firmware ignores the env vars. */
  enabled: boolean;
  mode?: string | null;
  gps: unknown;
  sync: unknown;
  /**
   * Device config sends a key only while that slider is active for the
   * selected mode. Fleet defaults send every valid value: the env vars
   * apply later, whenever a device is in transit or storage.
   */
  respectMode: boolean;
}

export function intervalsForSave(input: IntervalSaveInput): {
  gps_interval_min?: number;
  sync_interval_min?: number;
} {
  if (!input.enabled) return {};

  const result: { gps_interval_min?: number; sync_interval_min?: number } = {};
  const gps = parseIntervalMinutes(input.gps);
  const sync = parseIntervalMinutes(input.sync);
  if (gps !== null && (!input.respectMode || gpsIntervalApplies(input.mode))) {
    result.gps_interval_min = gps;
  }
  if (sync !== null && (!input.respectMode || syncIntervalApplies(input.mode))) {
    result.sync_interval_min = sync;
  }
  return result;
}

function wholeMinutes(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) return null;
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^[+]?\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}
