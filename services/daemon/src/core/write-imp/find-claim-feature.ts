import { toClaimKey } from '../rows/to-imp-claim';
import type { Imp } from './imp';

// Two features may refuse with the same code, so the code can't tell whose claim it is.
export function findClaimFeature(claim: Imp['claim'] | undefined): string | null {
  return toClaimKey(claim)?.feature ?? null;
}
