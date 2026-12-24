import * as z from 'zod';
import { ACCESS } from '../contract/access';
import { accessMeta } from '../contract/access-meta';
import { contractBase as base } from '../contract/contract-base';
import { ImpRefSchema } from '../schemas/imp-ref-schema';
import { LeaseLabelSchema, LeaseSchema, LeaseTtlSchema } from './lease-schema';

// A lease labelled `hold` never blocks a sleep, so it would hold nothing.
const LeaseInputSchema = z.strictObject({
  name: ImpRefSchema,
  label: LeaseLabelSchema.refine((label) => label !== 'hold', 'hold is the label imps.hold writes'),
  ttlSeconds: LeaseTtlSchema,
});

export const leasesContract = {
  acquire: base.meta(ACCESS.execImp).input(LeaseInputSchema).output(LeaseSchema),

  renew: base.meta(ACCESS.execImp).input(LeaseInputSchema).output(LeaseSchema),

  release: base
    .meta(ACCESS.execImp)
    .input(z.strictObject({ name: ImpRefSchema, label: LeaseLabelSchema }))
    .output(z.object({ released: z.boolean() })),

  list: base
    .meta(accessMeta({ access: { scope: 'exec', on: 'any', audit: false } }))
    .input(z.strictObject({ name: ImpRefSchema.optional(), label: LeaseLabelSchema.optional() }))
    .output(z.array(LeaseSchema)),
};
