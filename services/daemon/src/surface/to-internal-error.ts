import { ORPCError } from '@orpc/server';

// An error that is no oRPC error says nothing of itself to the caller: not its message, and not a
// `code` of its own, such as a file system error's.
export function toInternalError(error: unknown): ORPCError<string, unknown> {
  if (isORPCError(error)) {
    return error;
  }

  return new ORPCError('INTERNAL_SERVER_ERROR', {
    message: 'Internal server error',
    cause: error,
  });
}

// `instanceof` alone narrows the code and the data to `any`
function isORPCError(error: unknown): error is ORPCError<string, unknown> {
  return error instanceof ORPCError;
}
