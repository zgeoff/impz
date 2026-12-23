import * as z from 'zod';
import { OperationSchema } from '../schemas/operation-schema';
import { ACCESS } from './access';
import { contractBase as base } from './contract-base';

const OperationIDSchema = z.string().min(1).max(64);

// Each call names an operation, not an imp, so impd checks the caller against the operation's imp
// once it has read the operation.
export const operationsContract = {
  get: base
    .meta(ACCESS.readAny)
    .input(z.strictObject({ id: OperationIDSchema }))
    .output(OperationSchema),

  // the newest first
  list: base
    .meta(ACCESS.readAny)
    .input(z.strictObject({ limit: z.int().min(1).max(1000).optional() }).optional())
    .output(z.array(OperationSchema)),

  // Returns the operation when it ends, when it moves past `revision`, or after 60 s
  wait: base
    .meta(ACCESS.readAny)
    .input(z.strictObject({ id: OperationIDSchema, revision: z.int().nonnegative().optional() }))
    .output(OperationSchema),

  // Asks for the end of the operation and returns it. The operation ends once the step that runs
  // now does, and what it made is removed first.
  cancel: base
    .meta(ACCESS.manageAny)
    .input(z.strictObject({ id: OperationIDSchema }))
    .output(OperationSchema),
};
