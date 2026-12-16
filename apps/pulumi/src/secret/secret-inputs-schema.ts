import { GithubAppKeySchema, SecretBindingSchema, SecretNameSchema } from '@impz/api';
import * as z from 'zod';

// the older `kind: <preset>` and `kind: 'custom'` forms of a binding are no part of the provider
const BindingSchema = SecretBindingSchema.refine(
  (binding) =>
    binding.kind === undefined ||
    binding.kind === 'static' ||
    binding.kind === 'oauth' ||
    binding.kind === 'github-app',
  'must be a static, oauth or github-app binding, or a preset such as { preset: "github" }',
);

export const SecretInputsSchema = z.strictObject({
  name: SecretNameSchema,

  // a github-app secret's value is a PEM, which spans lines
  value: z.union([
    z
      .string()
      .min(1)
      .max(8192)
      .regex(/^[!-~]+$/u, 'must be printable ASCII without spaces'),
    GithubAppKeySchema,
  ]),
  binding: BindingSchema,
});

export type SecretInputs = z.infer<typeof SecretInputsSchema>;
