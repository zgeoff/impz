import { ImpClaimError } from '../../core/claims/imp-claim-error';
import type { ImpRecord } from '../../platform/db/list-imps';
import { formatImpTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import type { LiveCredential } from '../../platform/db/types';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
import { requireImpChange } from '../../services/access/principal/require-imp-change';

// Refuses a copy of the imp that its claim or the caller's rights bar. No credential means that
// impd itself makes the copy.
export function requireCopySource(
  target: Readonly<ImpTarget>,
  imp: ImpRecord | undefined,
  live: LiveCredential | undefined,
): ImpRecord {
  const reference = formatImpTarget(target);

  if (imp === undefined || (live !== undefined && imp.claim?.isHidden === true)) {
    throw buildNotFoundError('imp', reference);
  }

  if (imp.claim !== undefined) {
    throw new ImpClaimError(imp.claim.refusal);
  }

  if (live !== undefined) {
    target.checkHeld?.(live, imp);
  }

  requireImpChange(live, {
    current: toImpAttributes(imp),
    becomes: null,
    reference,
    scope: 'manage',
    forksOrMoves: true,
  });

  return imp;
}
