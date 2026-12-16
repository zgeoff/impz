import type { ImpClient } from '@impz/client';
import { callImpd } from '../impd/call-impd';
import type { ResourceChange } from '../types';
import { buildSecretValue, toSecretRef } from '../values';
import type { Props } from '../values';
import { buildKeyFingerprint } from './build-key-fingerprint';
import { isSameGrantable } from './is-same-grantable';
import { TokenInputsSchema } from './token-inputs-schema';
import { TokenStateSchema } from './token-state-schema';

export async function updateToken(
  client: ImpClient,
  change: ResourceChange,
): Promise<{ readonly outs: Props }> {
  const id = change.id;
  const news = change.news;
  const old = TokenStateSchema.parse(change.olds);
  const secret = old.secret === undefined ? {} : { secret: buildSecretValue(old.secret) };

  if (change.isPreview) {
    return { outs: { ...news, ...secret, sshKeyFingerprints: old.sshKeyFingerprints } };
  }

  const next = TokenInputsSchema.parse(news);
  const refs = (next.grantable ?? []).map((ref) => toSecretRef(ref));
  const isGrantableChanged = !isSameGrantable(old.grantable ?? [], next.grantable ?? []);
  const isPrefixChanged = next.imageRefPrefix !== old.imageRefPrefix;

  if (isGrantableChanged || isPrefixChanged) {
    const generations = Object.fromEntries(
      refs.flatMap((ref) => (ref.generation === null ? [] : [[ref.name, ref.generation]])),
    );

    await callImpd('tokens.update', () =>
      client.tokens.update({
        name: id,
        ...(isGrantableChanged && {
          grantable: refs.map((ref) => ref.name),
          ...(Object.keys(generations).length > 0 && { generations }),
        }),
        ...(isPrefixChanged && { imageRefPrefix: next.imageRefPrefix ?? null }),
      }),
    );
  }

  const wanted = new Map(
    (next.sshKeys ?? []).flatMap((key) => {
      const fingerprint = buildKeyFingerprint(key);

      return fingerprint === null ? [] : [[fingerprint, key] as const];
    }),
  );

  // remove first: impd refuses an added key while the token holds the most it may
  for (const fingerprint of old.sshKeyFingerprints) {
    if (!wanted.has(fingerprint)) {
      await callImpd('tokens.removeKey', () => client.tokens.removeKey({ name: id, fingerprint }));
    }
  }

  for (const [fingerprint, key] of wanted) {
    if (!old.sshKeyFingerprints.includes(fingerprint)) {
      await callImpd('tokens.addKey', () => client.tokens.addKey({ name: id, key }));
    }
  }

  return { outs: { ...news, ...secret, sshKeyFingerprints: [...wanted.keys()] } };
}
