import { SECRET_SIGNATURE, SIGNATURE_KEY, UNKNOWN } from './constants';

// Marks a property as a Pulumi secret in what the provider sends back, so a state file never
// holds it in plaintext. An unknown value stays unknown.
export function buildSecretValue(value: unknown): unknown {
  if (value === undefined || value === UNKNOWN) {
    return value;
  }

  return { [SIGNATURE_KEY]: SECRET_SIGNATURE, value };
}
