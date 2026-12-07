import * as z from 'zod';
import { EmptySchema } from '../schemas/empty-schema';
import {
  HostKeyInfoSchema,
  HostKeySchema,
  ThumbprintSchema,
  TrustedHostNameSchema,
  TrustedHostSchema,
} from '../schemas/host-key-schema';
import { ACCESS } from './access';
import { contractBase as base } from './contract-base';

export const hostsContract = {
  // a public key is public, as the identity keys are
  readKey: base.meta(ACCESS.readAny).output(HostKeyInfoSchema),

  // Whether this host trusts a key, asked by the thumbprint of the key, so a caller that may move
  // one imp, and not read the host, can still check that its host trusts the other host of a move.
  checkTrust: base
    .meta(ACCESS.readAny)
    .input(z.object({ issuer: HostKeySchema.shape.kid, thumbprint: ThumbprintSchema }))
    .output(z.object({ trust: z.enum(['trusted', 'unknown', 'other-key']) })),

  list: base.meta(ACCESS.readHost).output(z.array(TrustedHostSchema)),

  // The same name, issuer and key again changes nothing. Another key under the name, or the issuer
  // under another name, fails with CONFLICT.
  trust: base
    .meta(ACCESS.manageHost)
    .input(z.object({ name: TrustedHostNameSchema, key: HostKeySchema }))
    .output(TrustedHostSchema),

  untrust: base
    .meta(ACCESS.manageHost)
    .input(z.object({ name: TrustedHostNameSchema }))
    .output(EmptySchema),
};
