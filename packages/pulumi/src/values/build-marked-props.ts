import { buildSecretValue } from './build-secret-value';
import type { Props } from './parse-props';

// The props with each of the given keys marked as a Pulumi secret. A key that props lacks stays
// absent.
export function buildMarkedProps(props: Readonly<Props>, secretKeys: ReadonlySet<string>): Props {
  return Object.fromEntries(
    Object.entries(props).map(([key, value]) => [
      key,
      secretKeys.has(key) ? buildSecretValue(value) : value,
    ]),
  );
}
