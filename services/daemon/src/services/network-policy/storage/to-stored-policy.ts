import type { EgressPolicy } from '@impz/api';
import type { StoredPolicy } from '../types';

export function toStoredPolicy(policy: EgressPolicy): StoredPolicy {
  return { mode: policy.mode, allow: JSON.stringify(policy.allow) };
}
