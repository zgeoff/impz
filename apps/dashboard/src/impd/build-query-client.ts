import { readErrorStatus } from '@impz/client';
import { ORPCError } from '@orpc/client';
import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query';

export function buildQueryClient(onUnauthorized: () => void): QueryClient {
  const handleError = (error: Error): void => {
    if (isUnauthorized(error)) {
      onUnauthorized();
    }
  };

  return new QueryClient({
    defaultOptions: {
      queries: { retry: shouldRetry },
    },
    queryCache: new QueryCache({ onError: handleError }),
    mutationCache: new MutationCache({ onError: handleError }),
  });
}

export function isUnauthorized(error: unknown): boolean {
  return error instanceof ORPCError && readErrorStatus(error) === 401;
}

// an answer from impd (NOT_FOUND, INVALID_STATE, 401) does not change on a retry
function shouldRetry(failureCount: number, error: Error): boolean {
  if (failureCount >= 2) {
    return false;
  }

  const status = error instanceof ORPCError ? readErrorStatus(error) : undefined;

  return status === undefined || status >= 500;
}
