/**
 * Visited Cities hook using TanStack Query
 */

import { useQuery } from '@tanstack/react-query';
import { getVisitedCities } from '@/api/visitedCities';
import { isEnabled, type QueryEnabledOptions } from '@/lib/queryEnabled';

/**
 * Hook to fetch all unique cities visited by a device
 * Aggregates location history to city level
 */
export function useVisitedCities(
  serialNumber: string,
  from?: string,
  to?: string,
  options?: QueryEnabledOptions,
) {
  return useQuery({
    queryKey: ['visited-cities', serialNumber, from, to],
    queryFn: () => getVisitedCities(serialNumber, from, to),
    staleTime: 60_000, // Cache for 1 minute (historical data doesn't change often)
    enabled: isEnabled(!!serialNumber, options),
  });
}
