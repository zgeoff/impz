import { publicParts } from '../generated/public-parts';
import { callerContract } from './caller-contract';
import { collectProcedureLimits } from './collect-procedure-limits';

export const PROCEDURE_LIMITS = collectProcedureLimits(callerContract, publicParts);
