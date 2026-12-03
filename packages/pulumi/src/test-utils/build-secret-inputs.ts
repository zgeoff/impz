import { buildSecretValue } from '../values';

// the inputs of a Secret named relay-key, with its value marked as a Pulumi secret
export function buildSecretInputs(value: string, binding: Readonly<Record<string, unknown>>) {
  return { name: 'relay-key', value: buildSecretValue(value), binding };
}
