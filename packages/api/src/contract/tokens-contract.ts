import * as z from 'zod';
import { EmptySchema } from '../schemas/empty-schema';
import { IdentitySchema } from '../schemas/identity-schema';
import { NameInputSchema } from '../schemas/name-input-schema';
import { NameSchema } from '../schemas/name-schema';
import { NewTokenSchema } from '../schemas/new-token-schema';
import { NoInputSchema } from '../schemas/no-input-schema';
import { SecretNameSchema } from '../schemas/secret-schema';
import {
  GrantableUpdateSchema,
  ImageRefPrefixSchema,
  SshKeySchema,
  SshPublicKeySchema,
  TokenSchema,
} from '../schemas/token-schema';
import { ACCESS } from './access';
import { contractBase as base } from './contract-base';

// A record parse drops an own `__proto__` key, which would leave out a secret the caller meant to
// check, so the check runs on the input before the parse.
const GenerationsSchema = z
  .custom<Record<string, string>>(
    (generations) =>
      typeof generations !== 'object' ||
      generations === null ||
      !Object.hasOwn(generations, '__proto__'),
    'a generations key may not be __proto__',
  )
  .pipe(z.record(SecretNameSchema, z.string()));

export const tokensContract = {
  list: base.meta(ACCESS.manageHost).input(NoInputSchema).output(z.array(TokenSchema)),

  // This answer holds the token's secret, and no later call returns it.
  create: base
    .meta(ACCESS.manageHost)
    .input(NewTokenSchema)
    .output(z.object({ token: TokenSchema, secret: z.string() })),

  update: base
    .meta(ACCESS.manageHost)
    .input(
      z
        .strictObject({
          name: NameSchema,
          grantable: GrantableUpdateSchema.optional(),

          imageRefPrefix: ImageRefPrefixSchema.nullable().optional(),

          // each secret's generation as the caller last read it; fails with CONFLICT when one differs
          generations: GenerationsSchema.optional(),
        })
        .refine(
          (input) => input.grantable !== undefined || input.imageRefPrefix !== undefined,
          'must set grantable, imageRefPrefix or both',
        ),
    )
    .output(TokenSchema),

  delete: base.meta(ACCESS.manageHost).input(NameInputSchema).output(EmptySchema),

  addKey: base
    .meta(ACCESS.manageHost)
    .input(z.strictObject({ name: NameSchema, key: SshPublicKeySchema }))
    .output(SshKeySchema),

  removeKey: base
    .meta(ACCESS.manageHost)
    .input(z.strictObject({ name: NameSchema, fingerprint: z.string() }))
    .output(EmptySchema),

  whoami: base.meta(ACCESS.readAny).input(NoInputSchema).output(IdentitySchema),
};
