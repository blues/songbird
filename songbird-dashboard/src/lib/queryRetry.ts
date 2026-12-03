import type { DefaultOptions } from '@tanstack/react-query';
import { getHttpStatus } from '@/api/client';

/**
 * Same budget as TanStack Query's default `retry: 3`.
 * The retryer checks this before incrementing, so the first failure is `0`.
 */
export const QUERY_MAX_RETRIES = 3;

/**
 * Retry network failures and 5xx. 4xx (including 404) is terminal — the request
 * will not succeed if it is simply repeated.
 */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  const status = getHttpStatus(error);
  if (status !== undefined && status >= 400 && status < 500) {
    return false;
  }
  return failureCount < QUERY_MAX_RETRIES;
}

export const queryClientDefaultOptions: DefaultOptions = {
  queries: {
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: shouldRetryQuery,
  },
};
