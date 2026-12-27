import { ImpRefSchema, procedure } from '@impz/api/public';
import type { PublicPart } from '@impz/api/public';
import * as z from 'zod';
import { LeaseLabelSchema, LeaseSchema, LeaseSummarySchema, LeaseTtlSchema } from './lease-schema';

const LeaseInputSchema = z.strictObject({
  name: ImpRefSchema,
  label: LeaseLabelSchema.refine((label) => label !== 'hold', 'hold is the label imps.hold writes'),
  ttlSeconds: LeaseTtlSchema,
});

const WRITE = {
  access: { scope: 'exec', on: 'imp', fields: ['name'] },
  refusals: ['PRECONDITION_FAILED'],
  answersWithin: { seconds: 120 },
  whenCallerLeaves: 'goes on',
  canRepeat: true,
  onClaimedImp: 'refused',
} as const;

const START = { ...WRITE, may: ['start'] } as const;

export const PUBLIC = {
  flags: { leases: 'has no leases' },
  impFields: { leases: LeaseSummarySchema.optional() },
  errors: {
    LEASED: {
      status: 409,
      message: 'The imp is leased',
      data: LeaseSummarySchema,
      tailor: true,
    },
    LEASE_NOT_HELD: { status: 409, message: 'The caller holds no such lease' },
  },
  hookCodes: { stop: ['LEASED'] },
  procedures: {
    leases: {
      acquire: procedure(START).input(LeaseInputSchema).output(LeaseSchema),
      renew: procedure({ ...WRITE, refusals: [...WRITE.refusals, 'LEASE_NOT_HELD'] })
        .input(LeaseInputSchema)
        .output(LeaseSchema),
      release: procedure(WRITE)
        .input(z.strictObject({ name: ImpRefSchema, label: LeaseLabelSchema }))
        .output(z.object({ released: z.boolean() })),
      list: procedure({
        access: { on: 'any', scope: 'exec', filter: 'name', audit: false },
        refusals: ['NOT_FOUND'],
        answersWithin: { seconds: 120 },
        whenCallerLeaves: 'ends',
        canRepeat: true,
        onClaimedImp: 'answers',
      })
        .input(
          z.strictObject({ name: ImpRefSchema.optional(), label: LeaseLabelSchema.optional() }),
        )
        .output(z.array(LeaseSchema)),
    },
    imps: {
      hold: procedure(START)
        .input(z.strictObject({ name: ImpRefSchema, seconds: z.int().nonnegative() }))
        .output('imp'),
    },
  },
} as const satisfies PublicPart;
