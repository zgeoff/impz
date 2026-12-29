import { readImpById } from '../../platform/db/list-imps';
import type { ImpQueries } from '../../platform/db/open-database';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
import { readHeldClaimToken } from '../turns/read-held-claim-token';
import type { HeldRecord } from '../turns/types';
import { checkStoredClaim } from './check-stored-claim';
import { ImpClaimError } from './imp-claim-error';

export async function requireHeldClaim(
  db: ImpQueries,
  held: HeldRecord,
  action: 'run' | 'remove',
): Promise<void> {
  const current = await readImpById(db, held.id);

  if (current === undefined) {
    throw buildNotFoundError('imp', held.name);
  }

  const refusal = checkStoredClaim(current.claim, readHeldClaimToken(held), action);

  if (refusal !== null) {
    throw new ImpClaimError(refusal);
  }
}
