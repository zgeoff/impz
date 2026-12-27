import { oc } from '@orpc/contract';
import { partStopErrors } from '../generated/public-parts';
import type { ProcedureAccess } from '../schemas/procedure-access-schema';
import { LEGACY_ERRORS } from './imp-errors';

export interface ProcedureMeta {
  readonly access?: ProcedureAccess;
}

export const contractBase = oc.errors(LEGACY_ERRORS);
export const stopContractBase = contractBase.errors(partStopErrors);
