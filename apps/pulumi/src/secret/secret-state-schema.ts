import { SecretNameSchema } from '@impz/api';
import * as z from 'zod';
import { SecretInputsSchema } from './secret-inputs-schema';

const SecretRefStateSchema = z.object({ name: SecretNameSchema, generation: z.string() });

// what the provider keeps in state: the inputs, without a value after an import, and impd's
// answers. An older provider saved every field the program set, so state ignores the ones inputs
// refuse.
export const SecretStateSchema = SecretInputsSchema.extend({
  value: SecretInputsSchema.shape.value.optional(),
  ref: SecretRefStateSchema,
  status: z.enum(['ready', 'pending', 'needs_login', 'failed']).optional(),
}).strip();
