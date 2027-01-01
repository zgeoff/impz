import { publicParts } from '../generated/public-parts';
import { collectProcedureLimits } from './collect-procedure-limits';

export const PROCEDURE_LIMITS = collectProcedureLimits(publicParts);
