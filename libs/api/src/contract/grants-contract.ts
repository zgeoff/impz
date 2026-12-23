import * as z from 'zod';
import { EmptySchema } from '../schemas/empty-schema';
import { ImpRefInputSchema } from '../schemas/imp-ref-input-schema';
import { ImpRefSchema } from '../schemas/imp-ref-schema';
import {
  GrantFilterInputSchema,
  GrantSchema,
  GrantScopeInputSchema,
  SecretNameSchema,
} from '../schemas/secret-schema';
import { ACCESS } from './access';
import { contractBase as base } from './contract-base';

export const grantsContract = {
  add: base
    .meta(ACCESS.manageGrant)
    .input(
      z.strictObject({
        name: ImpRefSchema,
        secret: SecretNameSchema,

        // null clears the grant's filter; left out keeps it
        filter: GrantFilterInputSchema.nullable().optional(),

        // fails with CONFLICT when the secret's generation differs
        generation: z.string().optional(),

        // required for a github-app secret and refused for every other kind; granting again
        // replaces the old scope
        scope: GrantScopeInputSchema.optional(),
      }),
    )
    .output(EmptySchema),

  remove: base
    .meta(ACCESS.manageGrant)
    .input(z.strictObject({ name: ImpRefSchema, secret: SecretNameSchema }))
    .output(EmptySchema),

  // the names alone, for a caller that needs no filter or scope
  listNames: base.meta(ACCESS.readImp).input(ImpRefInputSchema).output(z.array(SecretNameSchema)),

  list: base.meta(ACCESS.readImp).input(ImpRefInputSchema).output(z.array(GrantSchema)),
};
