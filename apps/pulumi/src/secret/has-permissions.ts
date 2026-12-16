import type { SecretInputs } from './secret-inputs-schema';

export function hasPermissions(inputs: Readonly<SecretInputs>): boolean {
  const binding = inputs.binding;

  return 'githubApp' in binding && binding.githubApp?.permissions !== undefined;
}
