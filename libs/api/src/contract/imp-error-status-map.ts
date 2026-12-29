import type { COMMON_ERROR_STATUSES } from '@orpc/client';
import { partStatuses } from '../generated/public-parts';
import type { IMP_ERRORS } from './imp-errors';

type ImpOwnCode = Exclude<keyof typeof IMP_ERRORS, keyof typeof COMMON_ERROR_STATUSES>;

// oRPC answers 400 for a code that the status map of its handler leaves out.
export const IMP_ERROR_STATUS_MAP: Readonly<Record<string, number>> = {
  RAM_BUDGET_EXCEEDED: 503,
  INVALID_STATE: 409,
  INVALID_RESUME: 409,
  DISK_FULL: 507,
  FREEZE_LOST: 409,
  CHECKPOINT_BUDGET_EXCEEDED: 409,
  AGENT_OUTDATED: 409,
  MOVING: 409,
  PARKED: 409,
  MINT_FAILED: 502,
  FILES_MISSING: 409,
  TOO_LATE: 409,
  POLICY_NOT_IN_FORCE: 503,
  ...partStatuses,
} satisfies Record<ImpOwnCode, number>;
