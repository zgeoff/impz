import { EGRESS_MODE_TRAITS } from '@impz/api';
import type { EgressPolicy } from '@impz/api';

export function isForwardedFreely(policy: EgressPolicy | undefined): boolean {
  if (policy === undefined) {
    return false;
  }

  const traits = EGRESS_MODE_TRAITS[policy.mode];

  return traits.isOpen || traits.isPublic;
}
