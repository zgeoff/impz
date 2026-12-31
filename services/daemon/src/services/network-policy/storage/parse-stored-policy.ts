import type { EgressPolicy } from '@impz/api';
import type { StoredPolicy } from '../types';
import { parseEgressPolicy } from './parse-egress-policy';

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
