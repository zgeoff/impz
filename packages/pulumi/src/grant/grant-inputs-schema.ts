import { GrantFilterInputSchema, GrantScopeInputSchema, NameSchema } from '@impz/api';
import * as z from 'zod';
import { SecretRefSchema } from '../values';

export const GrantInputsSchema = z.strictObject({
  imp: NameSchema,
  secret: SecretRefSchema,
  filter: GrantFilterInputSchema.optional(),

  // required for a github-app secret and refused for every other kind
  scope: GrantScopeInputSchema.optional(),
});
