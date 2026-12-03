/**
 * Request URL for fleet filtering. devices.test.ts mocks apiGet, so this file
 * drives the real client and asserts the query string the devices Lambda reads.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('aws-amplify/auth', () => ({
  fetchAuthSession: vi.fn().mockResolvedValue({
    tokens: {
      idToken: { toString: () => 'test-token' },
    },
  }),
}));

import { initializeApi } from './client';
import { getDevices } from './devices';

describe('getDevices request URL', () => {
  beforeEach(async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ devices: [], total: 0 }),
      }),
    );
    await initializeApi('https://api.test.com');
  });

  it('requests GET /v1/devices?fleet=<uid> and does not send fleet_uid', async () => {
    await getDevices('fleet:abc123');

    const url = new URL(vi.mocked(fetch).mock.calls[0][0] as string);
    expect(url.origin + url.pathname).toBe('https://api.test.com/v1/devices');
    expect(url.searchParams.get('fleet')).toBe('fleet:abc123');
    expect(url.searchParams.get('limit')).toBe('500');
    expect(url.searchParams.has('fleet_uid')).toBe(false);
  });

  it('omits the fleet param when no fleet is selected', async () => {
    await getDevices();

    const url = new URL(vi.mocked(fetch).mock.calls[0][0] as string);
    expect(url.pathname).toBe('/v1/devices');
    expect(url.searchParams.has('fleet')).toBe(false);
    expect(url.searchParams.get('limit')).toBe('500');
    expect(url.searchParams.has('fleet_uid')).toBe(false);
  });
});
