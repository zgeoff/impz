import { findClaimFeature } from '../../core/write-imp/find-claim-feature';
import type { Imp } from '../../core/write-imp/imp';

export function isMoveClaim(claim: Imp['claim'] | undefined): boolean {
  return findClaimFeature(claim) === 'moves';
}
