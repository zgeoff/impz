import { GithubAppKeySchema, SecretBindingSchema, SecretNameSchema } from '@impz/api';
import * as z from 'zod';
import { isRecord } from '../values/is-record';

// the older `kind: <preset>` and `kind: 'custom'` forms of a binding are no part of the provider
const BindingSchema = z.preprocess(
  toApiBinding,
  SecretBindingSchema.refine(
    (binding) =>
      binding.kind === undefined ||
      binding.kind === 'static' ||
      binding.kind === 'oauth' ||
      binding.kind === 'github-app',
    'must be a static, oauth or github-app binding, or a preset such as { preset: "github" }',
  ),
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

// Programs and saved state say clientId, the provider's own property, where impd's API says
// clientID.
function toApiBinding(binding: unknown, ctx: z.RefinementCtx): unknown {
  return isRecord(binding)
    ? {
        ...binding,
        ...('oauth' in binding && { oauth: toApiClient(binding, 'oauth', ctx) }),
        ...('githubApp' in binding && { githubApp: toApiClient(binding, 'githubApp', ctx) }),
      }
    : binding;
}

function toApiClient(
  binding: Readonly<Record<string, unknown>>,
  name: 'oauth' | 'githubApp',
  ctx: z.RefinementCtx,
): unknown {
  const config = binding[name];

  if (!isRecord(config)) {
    return config;
  }

  if ('clientID' in config) {
    ctx.addIssue({ code: 'custom', path: [name, 'clientID'], message: 'must be spelled clientId' });
  }

  if (!('clientId' in config)) {
    return config;
  }

  const { clientId, ...rest } = config;

  return { ...rest, clientID: clientId };
}
