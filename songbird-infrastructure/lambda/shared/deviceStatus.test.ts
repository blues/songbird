import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_OFFLINE_AFTER_MS, calculateDeviceStatus } from './deviceStatus';

const NOW = 1_700_000_000_000;

describe('calculateDeviceStatus', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns online when last_seen is within 15 minutes', () => {
    expect(
      calculateDeviceStatus({ status: 'online', last_seen: Date.now() - 60 * 1000 }),
    ).toBe('online');
  });

  it('returns offline when last_seen is 20 minutes ago even if stored status is online', () => {
    expect(
      calculateDeviceStatus({
        status: 'online',
        last_seen: Date.now() - 20 * 60 * 1000,
      }),
    ).toBe('offline');
  });

  it('returns offline when last_seen is exactly 15 minutes ago', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    expect(
      calculateDeviceStatus({
        status: 'online',
        last_seen: NOW - DEVICE_OFFLINE_AFTER_MS,
      }),
    ).toBe('offline');
  });

  it('returns online one millisecond inside the window', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    expect(
      calculateDeviceStatus({
        status: 'online',
        last_seen: NOW - DEVICE_OFFLINE_AFTER_MS + 1,
      }),
    ).toBe('online');
  });

  it('passes through a stored alert status', () => {
    expect(
      calculateDeviceStatus({
        status: 'alert',
        last_seen: Date.now() - 20 * 60 * 1000,
      }),
    ).toBe('alert');
  });

  it('returns offline when last_seen is missing', () => {
    expect(calculateDeviceStatus({ status: 'online' })).toBe('offline');
    expect(calculateDeviceStatus({ status: 'online', last_seen: null })).toBe('offline');
  });

  it('passes through alert when last_seen is missing', () => {
    expect(calculateDeviceStatus({ status: 'alert' })).toBe('alert');
  });
});
