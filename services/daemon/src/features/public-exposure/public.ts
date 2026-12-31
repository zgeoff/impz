import {
  ExposeInputSchema,
  ExposeResultSchema,
  ImpRefInputSchema,
  PublicAuthSchema,
  procedure,
} from '@impz/api/public';
import type { PublicPart } from '@impz/api/public';
import * as z from 'zod';

// A caller publishes only an imp it may manage, so the grants that reach an imp also decide who
// reaches it from the internet.
const CHANGE = {
  access: { scope: 'manage', on: 'imp', fields: ['name'] },
  refusals: ['PRECONDITION_FAILED'],
  answersWithin: { seconds: 120 },
  whenCallerLeaves: 'goes on',
  onClaimedImp: 'refused',
} as const;

export const PUBLIC = {
  impFields: {
    public: z
      .object({
        auth: PublicAuthSchema,

        // that the DNS record of the public address is late
        warning: z.string().optional(),
      })
      .optional(),
  },
  procedures: {
    imps: {
      // each call makes a new credential
      expose: procedure({ ...CHANGE, canRepeat: false })
        .input(ExposeInputSchema)
        .output(ExposeResultSchema),
      unexpose: procedure({ ...CHANGE, canRepeat: true })
        .input(ImpRefInputSchema)
        .output('imp'),
    },
  },
} as const satisfies PublicPart;
