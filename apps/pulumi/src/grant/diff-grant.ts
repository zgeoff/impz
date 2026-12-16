import type { ResourceDiff } from '../types';
import { splitUnknown, toSecretRef } from '../values';
import type { Props } from '../values';
import { GrantInputsSchema } from './grant-inputs-schema';
import { GrantStateSchema } from './grant-state-schema';

export function diffGrant(olds: Props, news: Props): ResourceDiff {
  const split = splitUnknown(news);
  const known = split.known;
  const unknownKeys = split.unknownKeys;
  const old = GrantStateSchema.parse(olds);
  const next = GrantInputsSchema.partial().parse(known);
  const isKnown = (key: string): boolean => !unknownKeys.has(key);
  const oldSecret = toSecretRef(old.secret);
  const nextSecret = next.secret === undefined ? null : toSecretRef(next.secret);

  const replaces = [
    ...(isKnown('imp') && next.imp !== old.imp ? ['imp'] : []),
    ...(nextSecret !== null && nextSecret.name !== oldSecret.name ? ['secret'] : []),
  ];

  // A rebind deleted the grant, so a new generation calls for a new grant.
  const isChanged =
    unknownKeys.size > 0 ||
    replaces.length > 0 ||
    (nextSecret?.generation !== null &&
      nextSecret?.generation !== undefined &&
      nextSecret.generation !== oldSecret.generation) ||
    (isKnown('filter') &&
      JSON.stringify(next.filter ?? null) !== JSON.stringify(old.filter ?? null)) ||
    (isKnown('scope') && JSON.stringify(next.scope ?? null) !== JSON.stringify(old.scope ?? null));

  return { changes: isChanged, replaces };
}
