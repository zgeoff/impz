import { IMP_ERROR_STATUS_MAP } from '@impz/api';
import { COMMON_ERROR_STATUSES } from '@orpc/server';

// oRPC answers 400 for a code that the status map of its handler leaves out.
export const ERROR_STATUS_MAP: Readonly<Record<string, number>> = {
  ...COMMON_ERROR_STATUSES,
  ...IMP_ERROR_STATUS_MAP,
};
