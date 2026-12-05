import * as z from 'zod';
import { AccessGrantSchema } from './access-grant-schema';
import { ApiActorSchema } from './api-call-schema';
import { SecretNameSchema } from './secret-schema';
import { ImageRefPrefixSchema, ImpPatternSchema, ScopeSchema } from './token-schema';

export const IdentitySchema = z.object({
  kind: ApiActorSchema,
  name: z.string(),
  scope: ScopeSchema,
  imps: z.array(ImpPatternSchema).readonly().nullable(),
  grantable: z.array(SecretNameSchema).readonly().default([]),
  imageRefPrefix: ImageRefPrefixSchema.nullable().default(null),

  // An impd from before grants sends none, so a client sees it missing.
  grants: z.array(AccessGrantSchema).readonly().optional(),
});

export type Identity = z.infer<typeof IdentitySchema>;
