import { ORPCError } from '@orpc/server';

// An error that is no oRPC error says nothing of itself to the caller: not its message, and not a
// `code` of its own, such as a file system error's.
export function toInternalError(error: unknown): ORPCError<string, unknown> {
  if (error instanceof ORPCError) {
    return error;
  }

  return new ORPCError('INTERNAL_SERVER_ERROR', {
    message: 'Internal server error',
    cause: error,
  });
}
