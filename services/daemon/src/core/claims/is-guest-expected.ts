import type { ClaimView } from '../../platform/db/to-imp-claim';

// A claim that hides an imp says it is not one of this host's, unless its owner may run it here.
export function isGuestExpected(claim: ClaimView | undefined): boolean {
  return claim?.isHidden !== true || claim.ownerMay === 'run';
}
