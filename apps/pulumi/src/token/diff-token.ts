import { isDeepStrictEqual } from 'node:util';
import type { AccessGrant } from '@impz/api';
import type { ResourceDiff } from '../types';
import { isSameSet, splitUnknown } from '../values';
import type { Props } from '../values';
import { buildKeyFingerprint } from './build-key-fingerprint';
import { isSameGrantable } from './is-same-grantable';
import { TokenInputsSchema } from './token-inputs-schema';
import { TokenStateSchema } from './token-state-schema';

export function diffToken(olds: Props, news: Props): ResourceDiff {
  const split = splitUnknown(news);
  const known = split.known;
  const unknownKeys = split.unknownKeys;
  const old = TokenStateSchema.parse(olds);
  const next = TokenInputsSchema.partial().parse(known);
  const isKnown = (key: string): boolean => !unknownKeys.has(key);

  const replaces = [
    ...(isKnown('grants') && !isDeepStrictEqual(toGrantSet(next.grants), toGrantSet(old.grants))
      ? ['grants']
      : []),
    ...(isKnown('name') && next.name !== old.name ? ['name'] : []),
    ...(isKnown('scope') && next.scope !== old.scope ? ['scope'] : []),
    ...(isKnown('imps') && !isSameSet(next.imps ?? [], old.imps ?? []) ? ['imps'] : []),
  ];

  const nextFingerprints = (next.sshKeys ?? []).map((key) => buildKeyFingerprint(key) ?? key);

  const isChanged =
    unknownKeys.size > 0 ||
    replaces.length > 0 ||
    (isKnown('grantable') && !isSameGrantable(old.grantable ?? [], next.grantable ?? [])) ||
    (isKnown('imageRefPrefix') && next.imageRefPrefix !== old.imageRefPrefix) ||
    (isKnown('sshKeys') && !isSameSet(nextFingerprints, old.sshKeyFingerprints));

  return { changes: isChanged, replaces };
}

// A missing selector dimension and an empty one can cover different imps.
function toGrantSet(grants: readonly AccessGrant[] | undefined) {
  return new Set(
    grants?.map((grant) => {
      const on = grant.on;

      if (typeof on === 'string') {
        return grant;
      }

      return {
        scope: grant.scope,
        on: {
          ...on,
          projects: on.projects === undefined ? undefined : new Set(on.projects),
          names: on.names === undefined ? undefined : new Set(on.names),
          owners: on.owners === undefined ? undefined : new Set(on.owners),
        },
      };
    }),
  );
}
