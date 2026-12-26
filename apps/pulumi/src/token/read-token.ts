import type { ImpClient } from '@impz/client';
import { callImpd } from '../impd/call-impd';
import type { ResourceState } from '../types';
import { buildSecretValue, toSecretRef, writeSecretRef } from '../values';
import type { Props } from '../values';
import { buildKeyFingerprint } from './build-key-fingerprint';
import { mergeGrantable } from './merge-grantable';
import { TokenStateSchema } from './token-state-schema';

export async function readToken(
  client: ImpClient,
  id: string,
  props: Props,
): Promise<ResourceState | null> {
  const tokens = await callImpd('tokens.list', () => client.tokens.list());

  const found = tokens.find((token) => token.name === id);

  if (found === undefined) {
    return null;
  }

  const prior = TokenStateSchema.partial().parse(props);
  const fingerprints = found.sshKeys.map((key) => key.fingerprint);
  const priorRefs = (prior.grantable ?? []).map((ref) => toSecretRef(ref));
  const staleNames = found.staleGrantable ?? [];

  // only a secret that state holds no reference to needs impd's current generation, as after an
  // import
  const isListNeeded = found.grantable.some(
    (name) => !staleNames.includes(name) && !priorRefs.some((ref) => ref.name === name),
  );

  const secrets = isListNeeded ? await callImpd('secrets.list', () => client.secrets.list()) : [];

  const generations = new Map(
    secrets.flatMap((secret) =>
      secret.generation === undefined ? [] : [[secret.name, secret.generation] as const],
    ),
  );

  const grantable = mergeGrantable(priorRefs, found.grantable, staleNames, generations);

  const priorKeys = (prior.sshKeys ?? []).filter((key) =>
    fingerprints.includes(buildKeyFingerprint(key) ?? ''),
  );

  const inputs: Props = {
    name: found.name,
    ...(found.grants === undefined
      ? { scope: found.scope, ...(found.imps !== null && { imps: [...found.imps] }) }
      : { grants: found.grants }),
    ...((grantable.length > 0 || prior.grantable?.length === 0) && {
      grantable: grantable.map((ref) => writeSecretRef(ref)),
    }),
    ...(found.imageRefPrefix !== null && { imageRefPrefix: found.imageRefPrefix }),
    ...(prior.sshKeys !== undefined && { sshKeys: priorKeys }),
  };

  return {
    id,
    inputs,
    props: {
      ...inputs,
      sshKeyFingerprints: fingerprints,
      ...(prior.secret !== undefined && { secret: buildSecretValue(prior.secret) }),
    },
  };
}
