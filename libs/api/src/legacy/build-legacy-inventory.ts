import { COMMON_ERROR_STATUSES } from '@orpc/client';
import { callerContract } from '../contract/caller-contract';
import { collectProcedureAccess } from '../contract/collect-procedure-access';
import {
  CAPTURE_ERRORS,
  COMMON_ERRORS,
  LEGACY_ERRORS,
  POLICY_ERRORS,
  RESTORE_ERRORS,
} from '../contract/imp-errors';
import { sessionContract } from '../contract/session-contract';
import { ForkResultSchema, UpdateResultSchema } from '../schemas/imp-schema';
import { SYSTEM_FEATURES } from '../schemas/system-info-schema';

export function buildLegacyInventory() {
  return {
    groups: Object.keys(callerContract),
    paths: [
      ...collectProcedureAccess(callerContract),
      ...collectProcedureAccess(sessionContract),
    ].map((entry) => entry.path),
    flags: Object.keys(SYSTEM_FEATURES),
    fields: Object.keys({ ...ForkResultSchema.shape, ...UpdateResultSchema.shape }),
    errors: [
      ...Object.keys(LEGACY_ERRORS),
      ...Object.keys(COMMON_ERRORS),
      ...Object.keys(RESTORE_ERRORS),
      ...Object.keys(POLICY_ERRORS),
      ...Object.keys(CAPTURE_ERRORS),
    ],
    reserved: Object.keys(COMMON_ERROR_STATUSES),
  };
}
