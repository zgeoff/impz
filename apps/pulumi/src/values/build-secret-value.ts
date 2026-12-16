import { SECRET_SIGNATURE, SIGNATURE_KEY, UNKNOWN } from './constants';
import { isRecord } from './is-record';

// Marks a property as a Pulumi secret in what the provider sends back, so a state file never
// holds it in plaintext. An unknown value stays unknown, and a marked value stays as it is.
export function buildSecretValue(value: unknown): unknown {
  if (value === undefined || value === UNKNOWN) {
    return value;
  }

  if (isRecord(value) && value[SIGNATURE_KEY] === SECRET_SIGNATURE) {
    return value;
  }

  return { [SIGNATURE_KEY]: SECRET_SIGNATURE, value };
}
