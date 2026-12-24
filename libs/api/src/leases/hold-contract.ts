import * as z from 'zod';
import { ACCESS } from '../contract/access';
import { contractBase as base } from '../contract/contract-base';
import { ImpRefSchema } from '../schemas/imp-ref-schema';
import { ImpSchema } from '../schemas/imp-schema';

export const holdContract = base
  .meta(ACCESS.execImp)
  .input(z.strictObject({ name: ImpRefSchema, seconds: z.int().nonnegative() }))
  .output(ImpSchema);
