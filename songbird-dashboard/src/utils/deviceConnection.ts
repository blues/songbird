/**
 * Whether a device is connected, using the same rule as
 * `calculateDeviceStatus` in songbird-infrastructure/lambda/api-devices:
 * online when `last_seen` is within 15 minutes, otherwise offline.
 *
 * The API already applies this before it returns `device.status`. The
 * Command & Control panel used to ignore both fields and always show the
 * "Connected" melody name. Recompute from `last_seen` when it is present so a
 * stale `status: "online"` cannot report a device that has not synced in months.
 */

import type { DeviceStatus } from '@/types';

/** Online if seen strictly within this window. Matches api-devices. */
export const DEVICE_ONLINE_THRESHOLD_MS = 15 * 60 * 1000;

const EPOCH_MS_THRESHOLD = 1e11;

export type DeviceConnection = 'connected' | 'offline';

function lastSeenToMs(lastSeen: string | number): number | null {
  if (typeof lastSeen === 'number') {
    if (!Number.isFinite(lastSeen)) return null;
    return Math.abs(lastSeen) < EPOCH_MS_THRESHOLD ? lastSeen * 1000 : lastSeen;
  }
  const trimmed = lastSeen.trim();
  if (trimmed === '') return null;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return lastSeenToMs(Number(trimmed));
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
}

export function deviceConnectionState(input: {
  status?: DeviceStatus | string | null;
  lastSeen?: string | number | null;
  now?: number;
}): DeviceConnection {
  const now = input.now ?? Date.now();

  if (input.lastSeen != null && input.lastSeen !== '') {
    const seenMs = lastSeenToMs(input.lastSeen);
    if (seenMs != null) {
      return now - seenMs < DEVICE_ONLINE_THRESHOLD_MS ? 'connected' : 'offline';
    }
  }

  return input.status === 'online' ? 'connected' : 'offline';
}
