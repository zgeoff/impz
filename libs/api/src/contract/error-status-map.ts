import { COMMON_ERROR_STATUSES } from '@orpc/client';
import { IMP_ERROR_STATUS_MAP } from './imp-error-status-map';

// the HTTP status of every code that impd answers
export const ERROR_STATUS_MAP: Readonly<Record<string, number>> = {
  ...COMMON_ERROR_STATUSES,
  ...IMP_ERROR_STATUS_MAP,
};
