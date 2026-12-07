import * as z from 'zod';
import { ImpPatternSchema } from './imp-pattern-schema';
import { NameSchema } from './name-schema';
import { NewTokenGrantSchema } from './new-token-grant-schema';
import { ScopeSchema } from './scope-schema';
import {
  GrantableSchema,
  ImageRefPrefixSchema,
  MAX_SSH_KEYS,
  SshPublicKeySchema,
} from './token-schema';

export const MAX_TOKEN_GRANTS = 32;

// A token is made with grants, or with the scope and imp patterns that it had before grants, and
// never with both.
export const NewTokenSchema = z
  .object({
    name: NameSchema,
    grants: z.array(NewTokenGrantSchema).min(1).max(MAX_TOKEN_GRANTS).optional(),
    scope: ScopeSchema.optional(),
    imps: z.array(ImpPatternSchema).min(1).max(32).optional(),
    sshKeys: z.array(SshPublicKeySchema).min(1).max(MAX_SSH_KEYS).optional(),

    grantable: GrantableSchema.optional(),

    imageRefPrefix: ImageRefPrefixSchema.optional(),
  })
  .refine(
    (input) =>
      input.grants === undefined
        ? input.scope !== undefined
        : input.scope === undefined && input.imps === undefined,
    'must set grants, or scope with optional imps, and not both forms',
  );

export type NewToken = z.infer<typeof NewTokenSchema>;
