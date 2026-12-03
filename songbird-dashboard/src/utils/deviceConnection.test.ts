import { describe, expect, it } from 'vitest';
import { DEVICE_ONLINE_THRESHOLD_MS, deviceConnectionState } from './deviceConnection';

const NOW = Date.parse('2026-12-03T21:00:00.000Z');

describe('deviceConnectionState', () => {
  it('is offline when last_seen is months old, even if status is still online', () => {
    expect(
      deviceConnectionState({
        status: 'online',
        lastSeen: '2026-03-03T21:00:00.000Z',
        now: NOW,
      })
    ).toBe('offline');
  });

  it('is connected when last_seen is inside the 15 minute window', () => {
    expect(
      deviceConnectionState({
        status: 'offline',
        lastSeen: new Date(NOW - 10 * 60 * 1000).toISOString(),
        now: NOW,
      })
    ).toBe('connected');
  });

  it('treats a last_seen of exactly 15 minutes as offline', () => {
    expect(
      deviceConnectionState({
        status: 'online',
        lastSeen: NOW - DEVICE_ONLINE_THRESHOLD_MS,
        now: NOW,
      })
    ).toBe('offline');
  });

  it('falls back to status when last_seen is missing', () => {
    expect(deviceConnectionState({ status: 'online', now: NOW })).toBe('connected');
    expect(deviceConnectionState({ status: 'offline', now: NOW })).toBe('offline');
    expect(deviceConnectionState({ status: 'unknown', now: NOW })).toBe('offline');
  });

  it('treats epoch seconds and milliseconds as the same last_seen instant', () => {
    const seenSeconds = Math.floor((NOW - 10 * 60 * 1000) / 1000);
    expect(deviceConnectionState({ lastSeen: seenSeconds, status: 'offline', now: NOW })).toBe('connected');
    expect(deviceConnectionState({ lastSeen: seenSeconds * 1000, status: 'offline', now: NOW })).toBe('connected');
    expect(deviceConnectionState({ lastSeen: String(seenSeconds), status: 'offline', now: NOW })).toBe('connected');
  });

  it('is offline for zero or a small last_seen even when status is online', () => {
    expect(deviceConnectionState({ lastSeen: 0, status: 'online', now: NOW })).toBe('offline');
    expect(deviceConnectionState({ lastSeen: '0', status: 'online', now: NOW })).toBe('offline');
    expect(deviceConnectionState({ lastSeen: 60, status: 'online', now: NOW })).toBe('offline');
    expect(deviceConnectionState({ lastSeen: null, status: 'online', now: NOW })).toBe('connected');
  });

  it('treats a future last_seen inside the window as connected in either unit', () => {
    const futureSeconds = Math.floor(NOW / 1000) + 5 * 60;
    expect(deviceConnectionState({ lastSeen: futureSeconds, status: 'offline', now: NOW })).toBe('connected');
    expect(deviceConnectionState({ lastSeen: futureSeconds * 1000, status: 'offline', now: NOW })).toBe('connected');
  });
});
