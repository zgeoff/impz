import { getErrorMessage } from '@impz/shared';
import { ORPCError } from '@orpc/server';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { toORPCError } from '../to-orpc-error';

export function toPeerError(error: unknown): ORPCError<string, unknown> {
  const converted = toORPCError(error);

  if (converted instanceof ORPCError) {
    return new ORPCError(String(converted.code), {
      message: converted.message,
      data: converted.data,
      cause: converted.cause,
    });
  }

  getImpdLogger('move').error('{error}', { error: getErrorMessage(error) });

  return new ORPCError('INTERNAL_SERVER_ERROR', { message: getErrorMessage(error) });
}
