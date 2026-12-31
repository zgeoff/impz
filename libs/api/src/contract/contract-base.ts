import { oc } from '@orpc/contract';
import { partErrors, partStopErrors } from '../generated/public-parts';
import type { ProcedureAccess } from '../schemas/procedure-access-schema';
import { LEGACY_ERRORS } from './imp-errors';

export interface ProcedureMeta {
  readonly access?: ProcedureAccess;
}

// every call on an imp can meet one that a feature has claimed
export const contractBase = oc.errors({ ...LEGACY_ERRORS, MOVING: partErrors.MOVING });
export const stopContractBase = contractBase.errors(partStopErrors);
