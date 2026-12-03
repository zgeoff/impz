import { SecretBindingSchema, SecretNameSchema } from '@impz/api';
import * as z from 'zod';

// the older `kind: <preset>` and `kind: 'custom'` forms of a binding are no part of the provider
const BindingSchema = SecretBindingSchema.refine(
  (binding) => binding.kind === undefined || binding.kind === 'static' || binding.kind === 'oauth',
  'must be a static or oauth binding, or a preset such as { preset: "github" }',
);

export const SecretInputsSchema = z.object({
  name: SecretNameSchema,
  value: z
    .string()
    .min(1)
    .max(8192)
    .regex(/^[!-~]+$/u, 'must be printable ASCII without spaces'),
  binding: BindingSchema,
});

export type SecretInputs = z.infer<typeof SecretInputsSchema>;
