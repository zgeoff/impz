import { OUTPUT_SIGNATURE, SECRET_SIGNATURE, SIGNATURE_KEY, UNKNOWN } from './constants';
import { isRecord } from './is-record';

// Strips Pulumi's secret and output wrappers from a property that came over gRPC, drops a property
// that holds null, and leaves an unknown value as UNKNOWN, so the rest of the provider reads plain
// data.
export function parsePulumiValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => parsePulumiValue(entry));
  }

  if (!isRecord(value)) {
    return value;
  }

  const signature = value[SIGNATURE_KEY];

  if (signature === SECRET_SIGNATURE) {
    return parsePulumiValue(value['value']);
  }

  if (signature === OUTPUT_SIGNATURE) {
    return 'value' in value ? parsePulumiValue(value['value']) : UNKNOWN;
  }

  if (signature !== undefined) {
    return UNKNOWN;
  }

  return Object.fromEntries(
    Object.entries(value)
      .map(([key, entry]) => [key, parsePulumiValue(entry)] as const)
      .filter(([, entry]) => entry !== null),
  );
}
