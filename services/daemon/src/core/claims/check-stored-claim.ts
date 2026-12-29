import type { ClaimView } from '../../platform/db/to-imp-claim';
import { readStoredClaimKey } from '../../platform/db/to-imp-claim';
import { buildRefused } from '../tables/refused';
import type { ClaimToken } from '../write-imp/claim';
import { buildClaimToken } from './build-claim-token';

export function checkStoredClaim(
  claim: ClaimView | undefined,
  token: ClaimToken | undefined,
  action: 'turn' | 'write' | 'run' | 'remove',
) {
  if (claim === undefined) {
    return token === undefined
      ? null
      : buildRefused('CLAIM_ENDED', 'The claim on this imp has ended.');
  }

  if (token === undefined) {
    return claim.refusal;
  }

  const stored = readStoredClaimKey(claim);

  if (stored === null || token !== buildClaimToken(stored.feature, stored.key)) {
    return buildRefused('CLAIM_CHANGED', 'Another claim now holds the imp.');
  }

  if (
    (claim.ownerMay === 'remove' && action !== 'remove') ||
    (claim.ownerMay === 'keep' && action === 'run')
  ) {
    return claim.refusal;
  }

  return null;
}
