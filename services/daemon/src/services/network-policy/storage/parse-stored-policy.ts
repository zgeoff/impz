import type { EgressPolicy } from '@impz/api';
import { parseEgressPolicy } from '../../../platform/db/parse-egress-policy';
import type { StoredPolicy } from '../types';

// none blocks everything: a value impd did not write fails closed
const CLOSED: EgressPolicy = { mode: 'none', allow: [] };

export function parseStoredPolicy(stored: StoredPolicy | undefined): EgressPolicy {
  if (stored === undefined) {
    return CLOSED;
  }

  try {
    const list: unknown = JSON.parse(stored.allow);

    return parseEgressPolicy(stored.mode, list) ?? CLOSED;
  } catch {
    return CLOSED;
  }
}
