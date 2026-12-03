import type { Secret } from '@impz/api';
import type { ImpClient } from '@impz/client';
import { callImpd } from '../impd/call-impd';
import type { ResourceState } from '../types';
import { buildSecretValue } from '../values';
import type { Props } from '../values';
import { buildCanonicalBinding, buildCanonicalSecret, isSameBinding } from './canonical-binding';
import { SecretStateSchema } from './secret-state-schema';

export async function readSecret(
  client: ImpClient,
  id: string,
  props: Props,
): Promise<ResourceState | null> {
  const secrets = await callImpd('secrets.list', () => client.secrets.list());

  const found = secrets.find((secret) => secret.name === id);

  if (found === undefined) {
    return null;
  }

  if (found.generation === undefined) {
    throw new Error(
      `impd did not report a generation for secret ${id}; it needs the secretGenerations feature`,
    );
  }

  const prior = SecretStateSchema.partial().parse(props);

  // the state's binding stays as the program wrote it while it still means what impd holds
  const binding =
    prior.binding !== undefined &&
    isSameBinding(buildCanonicalBinding(prior.binding), buildCanonicalSecret(found))
      ? props['binding']
      : buildBinding(found);

  const inputs: Props = {
    name: found.name,
    binding,

    // impd never returns a value, so the one in state is all there is
    ...(prior.value !== undefined && { value: buildSecretValue(prior.value) }),
  };

  return {
    id,
    inputs,
    props: {
      ...inputs,
      ref: { name: found.name, generation: found.generation },
      ...(found.oauth !== undefined && { status: found.oauth.status }),
    },
  };
}

function buildBinding(secret: Readonly<Secret>): Props {
  const rules = secret.rules.map((rule) => ({ ...rule }));

  if (secret.kind === 'oauth' && secret.oauth !== undefined) {
    return {
      kind: 'oauth',
      rules,
      env: [...secret.env],
      oauth: {
        tokenUrl: secret.oauth.tokenUrl,
        clientId: secret.oauth.clientId,
        tokenFormat: secret.oauth.tokenFormat,
      },
    };
  }

  return { kind: secret.kind, rules, env: [...secret.env] };
}
