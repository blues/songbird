/**
 * Tailwind class for a device map pin.
 * Matches the fleet map: online green, offline red, anything else gray.
 */
export function devicePinClass(status?: string | null): string {
  if (status === 'online') return 'text-green-500';
  if (status === 'offline') return 'text-red-500';
  return 'text-gray-400';
}
