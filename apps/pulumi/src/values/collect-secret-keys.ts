import { SECRET_SIGNATURE, SIGNATURE_KEY } from './constants';
import { isRecord } from './is-record';

// The top-level keys of a property bag, as it came over gRPC, that hold a Pulumi secret at any
// depth. A key the caller marked secret has to come back marked, or a state file keeps it in
// plaintext.
export function collectSecretKeys(props: unknown): ReadonlySet<string> {
  if (!isRecord(props)) {
    return new Set();
  }

  return new Set(
    Object.entries(props)
      .filter(([, value]) => hasSecret(value))
      .map(([key]) => key),
  );
}

function hasSecret(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some((entry) => hasSecret(entry));
  }

  if (!isRecord(value)) {
    return false;
  }

  return (
    value[SIGNATURE_KEY] === SECRET_SIGNATURE ||
    Object.values(value).some((entry) => hasSecret(entry))
  );
}
