import type { ImpClaimRecord } from '../../platform/db/read-imp-claim';
import { buildRefused } from '../build-refused';
import type { ClaimToken, Refused } from '../types';
import { toClaimToken } from './to-claim-token';

// Compares the claim on an imp with the token that a caller brought
export function checkClaim(
  claim: ImpClaimRecord | null,
  token: ClaimToken | undefined,
): Refused | null {
  if (token === undefined) {
    return claim === null ? null : { kind: 'refused', ...claim.refusal };
  }

  if (claim === null) {
    return buildRefused('CLAIM_ENDED', 'nobody claims this imp any more');
  }

  return toClaimToken(claim.feature, claim.key) === token
    ? null
    : buildRefused('CLAIM_CHANGED', 'another claim is on this imp');
}
