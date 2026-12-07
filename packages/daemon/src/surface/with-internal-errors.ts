import { ORPCError } from '@orpc/server';
import { toInternalError } from './to-internal-error';

// Around a procedure's own run only: a request that a handler cannot decode is the caller's
// mistake, and oRPC answers that one itself.
export async function withInternalErrors<T>(
  run: () => Promise<T>,
  logFailure: (failure: unknown) => void,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof ORPCError)) {
      logFailure(error);
    }

    throw toInternalError(error);
  }
}
