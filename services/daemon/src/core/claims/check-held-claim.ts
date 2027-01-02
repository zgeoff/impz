import type { ImpQueries } from '../../platform/db/open-database';
import { buildNotFoundRefusal } from '../errors/build-not-found-refusal';
import { readImpById } from '../rows/list-imps';
import type { Refused } from '../tables/refused';
import { readHeldClaimToken } from '../turns/read-held-claim-token';
import type { HeldRecord } from '../turns/types';
import { checkStoredClaim } from './check-stored-claim';

// whether the turn still holds the claim of its imp, as the row is now
export async function checkHeldClaim(
  db: ImpQueries,
  held: HeldRecord,
  action: 'run' | 'remove',
): Promise<Refused | null> {
  const current = await readImpById(db, held.id);

  return current === undefined
    ? buildNotFoundRefusal('imp', held.name)
    : checkStoredClaim(current.claim, readHeldClaimToken(held), action);
}
