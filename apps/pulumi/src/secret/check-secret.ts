import { GithubAppKeySchema } from '@impz/api';
import type * as z from 'zod';
import type { CheckOutcome } from '../types';
import { buildSecretValue, collectFailures, splitUnknown } from '../values';
import type { CheckFailure, Props } from '../values';
import { buildCanonicalBinding, isRebind } from './canonical-binding';
import { SecretInputsSchema } from './secret-inputs-schema';

// a Secret that read returned has no value: impd never reveals one, so check accepts the absence
// and create and update refuse it
const CheckInputsSchema = SecretInputsSchema.partial({ value: true });

export function checkSecret(olds: Props, news: Props): CheckOutcome {
  const split = splitUnknown(news);
  const known = split.known;
  const unknownKeys = split.unknownKeys;
  const parsed = CheckInputsSchema.safeParse(known);

  const failures = parsed.success
    ? [
        ...collectValueFailures(parsed.data),
        ...collectRebindFailures(olds, parsed.data, unknownKeys),
      ]
    : collectFailures(parsed.error, unknownKeys).map((failure) => ({
        // the property as the program spells it
        property: failure.property.replace(/clientID$/u, 'clientId'),
        reason: failure.reason,
      }));

  // a program that sets the value without the SDK still gets it into state as a secret
  const value = news['value'];

  return {
    inputs: typeof value === 'string' ? { ...news, value: buildSecretValue(value) } : news,
    failures,
  };
}

// Only a github-app secret holds a PEM, which spans lines, and impd refuses any other value for it.
function collectValueFailures(next: z.infer<typeof CheckInputsSchema>): CheckFailure[] {
  if (next.value === undefined) {
    return [];
  }

  const isGithubApp = !('preset' in next.binding) && next.binding.kind === 'github-app';

  if (isGithubApp) {
    return GithubAppKeySchema.safeParse(next.value).success
      ? []
      : [{ property: 'value', reason: 'must be the App’s PEM private key' }];
  }

  return /^[!-~]+$/u.test(next.value)
    ? []
    : [{ property: 'value', reason: 'must be printable ASCII without spaces' }];
}

// A value only means what its binding pairs it with. When the binding moves between static and
// oauth, or the secret is oauth, impd trades the refresh token it holds, so the value that the
// older program set may be spent. The rebind needs a new value.
function collectRebindFailures(
  olds: Props,
  next: z.infer<typeof CheckInputsSchema>,
  unknownKeys: ReadonlySet<string>,
): CheckFailure[] {
  const old = SecretInputsSchema.pick({ binding: true }).strip().safeParse(olds);

  if (!old.success || unknownKeys.has('value') || unknownKeys.has('binding')) {
    return [];
  }

  const oldBinding = buildCanonicalBinding(old.data.binding);
  const newBinding = buildCanonicalBinding(next.binding);
  const needsValue = oldBinding.kind !== newBinding.kind || newBinding.kind === 'oauth';

  if (needsValue && isRebind(oldBinding, newBinding) && olds['value'] === next.value) {
    return [
      {
        property: 'value',
        reason:
          'a rebind of an oauth secret, or a move between static and oauth, needs a new value too: set the value that goes with the new binding',
      },
    ];
  }

  return [];
}
