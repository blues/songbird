import { describe, expect, it } from 'vitest';
import { devicePinClass } from './devicePinClass';

describe('devicePinClass', () => {
  it('uses green for online devices', () => {
    expect(devicePinClass('online')).toBe('text-green-500');
  });

  it('uses red for offline devices', () => {
    expect(devicePinClass('offline')).toBe('text-red-500');
  });

  it('uses gray for unknown, missing, or any other status', () => {
    expect(devicePinClass('unknown')).toBe('text-gray-400');
    expect(devicePinClass(undefined)).toBe('text-gray-400');
    expect(devicePinClass(null)).toBe('text-gray-400');
    expect(devicePinClass('')).toBe('text-gray-400');
    expect(devicePinClass('sleep')).toBe('text-gray-400');
  });
});
