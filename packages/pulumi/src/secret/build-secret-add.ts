import type { SecretAdd } from '@impz/api';
import type { SecretInputs } from './secret-inputs-schema';

interface AddFlags {
  readonly isReplace: boolean;
  readonly isRebind: boolean;
}

// The secrets.add input for a Secret's inputs. `replace` keeps the secret's name, generation and
// grants, and `rebind` also takes a new binding, with a new generation and no grants.
export function buildSecretAdd(inputs: SecretInputs, flags: AddFlags): SecretAdd {
  const base = {
    name: inputs.name,
    value: inputs.value,
    ...(flags.isReplace && { replace: true }),
    ...(flags.isRebind && { rebind: true }),
  };

  const binding = inputs.binding;

  if ('preset' in binding) {
    return { ...base, preset: binding.preset };
  }

  if (binding.kind === 'oauth') {
    return {
      ...base,
      kind: 'oauth',
      rules: binding.rules,
      oauth: binding.oauth,
      ...(binding.env !== undefined && { env: binding.env }),
    };
  }

  if (binding.kind === 'github-app') {
    return { ...base, kind: 'github-app', githubApp: binding.githubApp };
  }

  if (binding.kind === 'static') {
    return {
      ...base,
      kind: 'static',
      rules: binding.rules,
      ...(binding.env !== undefined && { env: binding.env }),
    };
  }

  throw new Error('the binding is neither static, oauth, github-app nor a preset');
}
