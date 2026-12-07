import { COMMON_ERROR_STATUS_MAP, MalformedResponseError, ORPCError } from '@orpc/client';

// A refusal that is no oRPC answer, such as impd's own 401 or a proxy's 502, as the oRPC error
// that its HTTP status names. Any other error passes through, so a successful status with a body
// that is no oRPC answer stays a failure, which an event stream opens again after.
export function toStatusNamedError(error: unknown): unknown {
  if (!(error instanceof MalformedResponseError) || error.response.status < 400) {
    return error;
  }

  const status = error.response.status;
  const named = Object.entries(COMMON_ERROR_STATUS_MAP).find(([, known]) => known === status);

  return new ORPCError(named?.[0] ?? 'MALFORMED_ORPC_ERROR_RESPONSE', {
    message: error.message,
    cause: error,
  });
}
