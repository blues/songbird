import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { ApiError } from '@/api/client';
import { QUERY_MAX_RETRIES, shouldRetryQuery } from './queryRetry';

describe('shouldRetryQuery', () => {
  it('does not retry a 404', () => {
    const error = new ApiError('missing', 404);
    expect(shouldRetryQuery(0, error)).toBe(false);
    expect(shouldRetryQuery(1, error)).toBe(false);
  });

  it('retries a 500 while under the default limit', () => {
    const error = new ApiError('unavailable', 500);
    expect(shouldRetryQuery(0, error)).toBe(true);
    expect(shouldRetryQuery(QUERY_MAX_RETRIES - 1, error)).toBe(true);
    expect(shouldRetryQuery(QUERY_MAX_RETRIES, error)).toBe(false);
  });

  it('retries a network error that has no status', () => {
    expect(shouldRetryQuery(0, new TypeError('Failed to fetch'))).toBe(true);
  });

  it('does not retry other 4xx responses', () => {
    expect(shouldRetryQuery(0, new ApiError('nope', 400))).toBe(false);
    expect(shouldRetryQuery(0, new ApiError('denied', 403))).toBe(false);
  });

  it('fetches a 404 once and retries a 500 through QueryClient', async () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: {
          retry: shouldRetryQuery,
          retryDelay: 0,
        },
      },
    });

    let notFoundCalls = 0;
    await expect(
      client.fetchQuery({
        queryKey: ['missing'],
        queryFn: () => {
          notFoundCalls += 1;
          throw new ApiError('missing', 404);
        },
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(notFoundCalls).toBe(1);

    let serverErrorCalls = 0;
    await expect(
      client.fetchQuery({
        queryKey: ['down'],
        queryFn: () => {
          serverErrorCalls += 1;
          throw new ApiError('unavailable', 500);
        },
      }),
    ).rejects.toMatchObject({ status: 500 });
    expect(serverErrorCalls).toBe(QUERY_MAX_RETRIES + 1);
  });
});
