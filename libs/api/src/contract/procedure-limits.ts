import { publicParts } from '../generated/public-parts';
import { callerContract } from './caller-contract';
import { collectProcedureLimits } from './collect-procedure-limits';
import { sessionContract } from './session-contract';

export const PROCEDURE_LIMITS = collectProcedureLimits(
  { ...callerContract, auth: { ...callerContract.auth, ...sessionContract.auth } },
  publicParts,
);
