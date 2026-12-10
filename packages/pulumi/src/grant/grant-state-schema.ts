import { GrantFilterSchema, GrantScopeSchema, NameSchema } from '@impz/api';
import * as z from 'zod';
import { SecretRefSchema } from '../values';

// an older provider saved every field the program set, so state ignores the ones inputs refuse
export const GrantStateSchema = z.object({
  imp: NameSchema,
  secret: SecretRefSchema,
  filter: GrantFilterSchema.optional(),
  scope: GrantScopeSchema.optional(),
});
