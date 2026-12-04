import type { OperatingMode } from '@/types';

/**
 * GPS and hub-sync schedule the firmware actually programs.
 *
 * `notecardConfigure()` and `notecardConfigureGPS()` hardcode this per mode.
 * Notehub env vars `gps_interval_min` and `sync_interval_min` are stored on
 * the config struct and are not passed into those calls. `envApplyModePreset()`
 * is never called. Screens that edit a mode must show this schedule, not the
 * stored numbers.
 */
const OPERATING_MODES: readonly OperatingMode[] = ['demo', 'transit', 'storage', 'sleep'];

export function isOperatingMode(value: string | null | undefined): value is OperatingMode {
  return !!value && (OPERATING_MODES as readonly string[]).includes(value);
}

export interface ModeIntervalPreset {
  gps: string;
  sync: string;
  gpsDetail: string;
  syncDetail: string;
}

export const INTERVAL_PRESET_SUMMARY =
  'Fixed by the selected operating mode. The device ignores custom GPS and sync intervals.';

export const MODE_INTERVAL_PRESETS: Record<OperatingMode, ModeIntervalPreset> = {
  demo: {
    gps: 'Off',
    sync: 'Immediate',
    gpsDetail: 'GPS is off. Location uses cell and Wi-Fi triangulation.',
    syncDetail: 'The Notecard stays connected and syncs immediately.',
  },
  transit: {
    gps: '60 sec',
    sync: '15 min',
    gpsDetail: 'GPS takes a fix every 60 seconds while tracking is on.',
    syncDetail: 'Hub inbound sync is 15 minutes. Outbound sync is every 10 minutes.',
  },
  storage: {
    gps: 'Off',
    sync: '60 min',
    gpsDetail: 'GPS is off. Location uses cell and Wi-Fi triangulation.',
    syncDetail: 'Hub inbound and outbound sync are both fixed at 60 minutes.',
  },
  sleep: {
    gps: 'Off',
    sync: 'On motion',
    gpsDetail: 'GPS is off.',
    syncDetail: 'The Notecard uses minimum connectivity and syncs when the device wakes.',
  },
};

export function intervalPresetForMode(mode: string | null | undefined): ModeIntervalPreset {
  if (isOperatingMode(mode)) {
    return MODE_INTERVAL_PRESETS[mode];
  }
  return MODE_INTERVAL_PRESETS.demo;
}

/**
 * Mode the form should show before the user edits it.
 * A pending mode the device has not reported yet is the schedule that will
 * run after the next sync, so it wins over a saved config mode that still
 * carries the previous mode's interval fields.
 */
export function modeShownInConfig(options: {
  savedMode?: string | null;
  pendingMode?: string | null;
  currentMode?: string | null;
}): OperatingMode {
  if (isOperatingMode(options.pendingMode) && options.pendingMode !== options.currentMode) {
    return options.pendingMode;
  }
  if (isOperatingMode(options.savedMode)) {
    return options.savedMode;
  }
  if (isOperatingMode(options.currentMode)) {
    return options.currentMode;
  }
  return 'demo';
}
