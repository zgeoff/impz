import type { ResourceDiff } from '../types';
import { splitUnknown } from '../values';
import type { Props } from '../values';
import { buildCanonicalBinding, isSameBinding } from './canonical-binding';
import { SecretInputsSchema } from './secret-inputs-schema';
import { SecretStateSchema, dropInstallationID } from './secret-state-schema';

export function diffSecret(olds: Props, news: Props): ResourceDiff {
  const split = splitUnknown(news);
  const known = split.known;
  const unknownKeys = split.unknownKeys;
  const old = SecretStateSchema.parse(olds);

  // a refresh sends the inputs in state as the news, and old state can hold an installation
  const knownInputs =
    'binding' in known ? { ...known, binding: dropInstallationID(known['binding']) } : known;

  const next = SecretInputsSchema.partial().parse(knownInputs);
  const isKnown = (key: string): boolean => !unknownKeys.has(key);
  const replaces = isKnown('name') && next.name !== old.name ? ['name'] : [];

  // impd never returns a value, so the value in state is the only one to compare with
  // an oauth secret that needs a login shows an update, which sends the value again
  const isChanged =
    unknownKeys.size > 0 ||
    old.status === 'needs_login' ||
    replaces.length > 0 ||
    (isKnown('value') && next.value !== old.value) ||
    (isKnown('binding') &&
      next.binding !== undefined &&
      !isSameBinding(buildCanonicalBinding(next.binding), buildCanonicalBinding(old.binding)));

  return { changes: isChanged, replaces };
}
