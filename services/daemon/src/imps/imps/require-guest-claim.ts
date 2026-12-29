import { checkStoredClaim } from '../../core/claims/check-stored-claim';
import { ImpClaimError } from '../../core/claims/imp-claim-error';
import { readHeldClaimToken } from '../../core/turns/read-held-claim-token';
import type { HeldRecord } from '../../core/turns/types';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';

export async function requireGuestClaim(db: ImpDatabase, held: HeldRecord): Promise<void> {
  const current = await readImpById(db, held.id);

  if (current === undefined) {
    throw buildNotFoundError('imp', held.name);
  }

  const refusal = checkStoredClaim(current.claim, readHeldClaimToken(held), 'run');

  if (refusal !== null) {
    throw new ImpClaimError(refusal);
  }
}
