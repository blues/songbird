import type { Alert, Device } from '@/types';

export interface AlertFleetScope {
  /** Alert records that belong to the current fleet selection. */
  alerts: Alert[];
  /** Count of those records. This is the Active Alerts stat. */
  activeAlertCount: number;
  /**
   * Distinct devices in `devices` that have at least one alert.
   * A device_uid with no device record is not included.
   */
  devicesWithAlerts: number;
}

/**
 * Scope alerts to a device list.
 *
 * `devices` is already limited to the selected fleet (or is every device when
 * the selection is All fleets). The alerts API cannot filter by fleet, so
 * membership is `alert.device_uid` belonging to one of those devices.
 *
 * Match on device_uid, not serial_number. Two listed rows can share a serial
 * (songbird-20 is two Notecard uids). Each row keeps its own alerts;
 * collapsing on serial would drop one uid.
 *
 * Alerts whose device is not in the list — for example a raw
 * `dev:868531061598350` note with no device record — are included only when
 * `includeOrphans` is true. The dashboard sets that for All fleets and leaves
 * it false for a specific fleet, including an empty one.
 */
export function scopeAlertsToDevices(
  alerts: Alert[],
  devices: Array<Pick<Device, 'device_uid'> & { serial_number?: string }>,
  includeOrphans: boolean
): AlertFleetScope {
  const deviceUids = new Set(devices.map((device) => device.device_uid));
  const scoped = includeOrphans
    ? alerts
    : alerts.filter((alert) => deviceUids.has(alert.device_uid));

  const alertedUids = new Set(scoped.map((alert) => alert.device_uid));
  let devicesWithAlerts = 0;
  for (const uid of deviceUids) {
    if (alertedUids.has(uid)) devicesWithAlerts += 1;
  }

  return {
    alerts: scoped,
    activeAlertCount: scoped.length,
    devicesWithAlerts,
  };
}
