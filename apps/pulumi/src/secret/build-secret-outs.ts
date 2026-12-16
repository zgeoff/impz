import type { SecretAdded } from '@impz/api';
import { buildSecretValue } from '../values';
import type { Props } from '../values';
import type { SecretInputs } from './secret-inputs-schema';

// the state that follows a call of secrets.add
export function buildSecretOuts(
  props: Props,
  inputs: SecretInputs,
  added: Readonly<SecretAdded>,
): Props {
  if (added.generation === undefined) {
    throw new Error(
      `impd did not report a generation for secret ${added.name}; it needs the secretGenerations feature`,
    );
  }

  return {
    ...props,
    value: buildSecretValue(inputs.value),
    ref: { name: added.name, generation: added.generation },
    ...(added.oauth !== undefined && { status: added.oauth.status }),
    ...(added.githubApp !== undefined && { status: added.githubApp.status }),
  };
}
