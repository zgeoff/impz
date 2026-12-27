import { COMMON_ERROR_STATUSES } from '@orpc/client';
import { callerContract } from '../contract/caller-contract';
import { collectProcedureAccess } from '../contract/collect-procedure-access';
import { LEGACY_ERRORS } from '../contract/imp-errors';
import { sessionContract } from '../contract/session-contract';
import { ForkResultSchema, UpdateResultSchema } from '../schemas/imp-schema';

export function buildLegacyInventory() {
  return {
    groups: Object.keys(callerContract),
    paths: [
      ...collectProcedureAccess(callerContract),
      ...collectProcedureAccess(sessionContract),
    ].map((entry) => entry.path),
    fields: Object.keys({ ...ForkResultSchema.shape, ...UpdateResultSchema.shape }),
    errors: Object.keys(LEGACY_ERRORS),
    reserved: Object.keys(COMMON_ERROR_STATUSES),
  };
}
