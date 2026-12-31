import {
  EmptySchema,
  HostKeyInfoSchema,
  HostKeySchema,
  HostUrlSchema,
  NoInputSchema,
  ThumbprintSchema,
  TrustedHostNameSchema,
  TrustedHostSchema,
  procedure,
} from '@impz/api/public';
import type { PublicPart } from '@impz/api/public';
import * as z from 'zod';

const COMMON = {
  refusals: [],
  answersWithin: null,
  whenCallerLeaves: 'goes on',
  canRepeat: true,
  onClaimedImp: 'names no imp',
} as const;

const READ_ANY = { ...COMMON, access: { scope: 'read', on: 'any' } } as const;
const READ_HOST = { ...COMMON, access: { scope: 'read', on: 'host' } } as const;
const MANAGE_HOST = { ...COMMON, access: { scope: 'manage', on: 'host' } } as const;

export const PUBLIC = {
  procedures: {
    hosts: {
      // a public key is public, as the identity keys are
      readKey: procedure(READ_ANY).input(NoInputSchema).output(HostKeyInfoSchema),

      // Whether this host trusts a key, asked by the thumbprint of the key, so a caller that may move
      // one imp, and not read the host, can still check that its host trusts the other host of a move.
      checkTrust: procedure(READ_ANY)
        .input(z.strictObject({ issuer: HostKeySchema.shape.kid, thumbprint: ThumbprintSchema }))
        .output(z.object({ trust: z.enum(['trusted', 'unknown', 'other-key']) })),

      listTrusted: procedure(READ_HOST).input(NoInputSchema).output(z.array(TrustedHostSchema)),

      // The same name, issuer, key and URL again sets only `isGrantsKept`, absent being false. Another
      // key or URL under the name, or the issuer under another name, fails with CONFLICT. The URL is
      // where a move to the host goes.
      trust: procedure({ ...MANAGE_HOST, refusals: ['BAD_REQUEST', 'CONFLICT'] })
        .input(
          z.strictObject({
            name: TrustedHostNameSchema,
            key: HostKeySchema,
            url: HostUrlSchema.optional(),
            isGrantsKept: z.boolean().optional(),
          }),
        )
        .output(TrustedHostSchema),

      untrust: procedure({ ...MANAGE_HOST, refusals: ['NOT_FOUND'] })
        .input(z.strictObject({ name: TrustedHostNameSchema }))
        .output(EmptySchema),
    },
  },
} as const satisfies PublicPart;
