import { GrantFilterSchema, NameSchema } from '@impz/api';
import * as z from 'zod';
import { SecretRefSchema } from '../values';

export const GrantInputsSchema = z.object({
  imp: NameSchema,
  secret: SecretRefSchema,
  filter: GrantFilterSchema.optional(),
});

export type GrantInputs = z.infer<typeof GrantInputsSchema>;
