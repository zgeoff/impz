import type { Imp } from '../write-imp/imp';

// A claim that hides an imp says it is not one of this host's, unless its owner may run it here.
export function isGuestExpected(claim: Imp['claim']): boolean {
  return claim?.isHidden !== true || claim.ownerMay === 'run';
}
