import { IMP_ERROR_STATUS_MAP } from '@impz/api';
import { COMMON_ERROR_STATUS_MAP, ORPCError, ResponseError } from '@orpc/client';

const CODE_STATUS_MAP: Readonly<Record<string, number>> = {
  ...COMMON_ERROR_STATUS_MAP,
  ...IMP_ERROR_STATUS_MAP,
};

// An oRPC error holds no HTTP status. The link sets the response it decoded the error from as the
// error's cause. An error that arrived inside an event stream has no response of its own, so it
// reads as the status impd answers for its code.
export function readErrorStatus(error: unknown): number | undefined {
  if (error instanceof ResponseError) {
    return error.response.status;
  }

  if (error instanceof Error && error.cause instanceof ResponseError) {
    return error.cause.response.status;
  }

  if (error instanceof ORPCError) {
    const code = String(error.code);

    return Object.hasOwn(CODE_STATUS_MAP, code) ? CODE_STATUS_MAP[code] : undefined;
  }

  return undefined;
}
