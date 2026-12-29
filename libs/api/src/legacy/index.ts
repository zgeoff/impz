import { buildLegacyInventory } from './build-legacy-inventory';

export { bindProcedure } from '../contract/bind-procedure';
export { callerContract as legacyCallerContract } from '../contract/caller-contract';
export { sessionContract } from '../contract/session-contract';
export { LEGACY_ERRORS, POLICY_ERRORS, RESTORE_ERRORS } from '../contract/imp-errors';
export { LegacyImpSchema } from '../schemas/imp-schema';
export { collectProcedureAccess } from '../contract/collect-procedure-access';
export const legacyInventory = buildLegacyInventory();
