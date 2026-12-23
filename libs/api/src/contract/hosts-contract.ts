import * as z from 'zod';
import { EmptySchema } from '../schemas/empty-schema';
import {
  HostKeyInfoSchema,
  HostKeySchema,
  HostUrlSchema,
  ThumbprintSchema,
  TrustedHostNameSchema,
  TrustedHostSchema,
} from '../schemas/host-key-schema';
import { NoInputSchema } from '../schemas/no-input-schema';
import { ACCESS } from './access';
import { contractBase as base } from './contract-base';

export const hostsContract = {
  // a public key is public, as the identity keys are
  readKey: base.meta(ACCESS.readAny).input(NoInputSchema).output(HostKeyInfoSchema),

  // Whether this host trusts a key, asked by the thumbprint of the key, so a caller that may move
  // one imp, and not read the host, can still check that its host trusts the other host of a move.
  checkTrust: base
    .meta(ACCESS.readAny)
    .input(z.strictObject({ issuer: HostKeySchema.shape.kid, thumbprint: ThumbprintSchema }))
    .output(z.object({ trust: z.enum(['trusted', 'unknown', 'other-key']) })),

  listTrusted: base.meta(ACCESS.readHost).input(NoInputSchema).output(z.array(TrustedHostSchema)),

  // The same name, issuer, key and URL again sets only `isGrantsKept`, absent being false. Another
  // key or URL under the name, or the issuer under another name, fails with CONFLICT. The URL is
  // where a move to the host goes.
  trust: base
    .meta(ACCESS.manageHost)
    .input(
      z.strictObject({
        name: TrustedHostNameSchema,
        key: HostKeySchema,
        url: HostUrlSchema.optional(),
        isGrantsKept: z.boolean().optional(),
      }),
    )
    .output(TrustedHostSchema),

  untrust: base
    .meta(ACCESS.manageHost)
    .input(z.strictObject({ name: TrustedHostNameSchema }))
    .output(EmptySchema),
};
