import { ORPCError } from '@orpc/server';
import { ImpdError } from '../platform/errors/impd-error';
import { ERROR_STATUS_MAP } from './error-status-map';

// An error whose code has no HTTP status stays as it was thrown, so its handler answers it as an
// internal error and not as the caller's mistake.
export function toORPCError(error: unknown): unknown {
  if (!(error instanceof ImpdError) || !Object.hasOwn(ERROR_STATUS_MAP, String(error.code))) {
    return error;
  }

  return new ORPCError(error.code, {
    message: error.message,
    data: error.data,
    cause: error.cause,
  });
}
