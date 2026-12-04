/**
 * Derive device connectivity at read time.
 *
 * Ingest always stores `status: 'online'` and nothing else updates it, so the
 * devices-table value cannot be shown as-is. A device is online when
 * `last_seen` (epoch ms) is within the last 15 minutes. A stored status of
 * `alert` is passed through unchanged.
 */

/** Seen at or before this age, the device is offline. */
export const DEVICE_OFFLINE_AFTER_MS = 15 * 60 * 1000;

export interface DeviceStatusSource {
  status?: string | null;
  last_seen?: number | null;
}

export function calculateDeviceStatus(item: DeviceStatusSource): string {
  if (item.status === 'alert') {
    return 'alert';
  }
  if (item.last_seen && Date.now() - item.last_seen < DEVICE_OFFLINE_AFTER_MS) {
    return 'online';
  }
  return 'offline';
}
