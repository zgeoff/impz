import { writeImpExposure } from '../../platform/db/list-imps';
import type { StoredPublicAuth } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';

export function seedImpExposure(db: ImpDatabase, id: string, exposure: StoredPublicAuth | null) {
  return withImpTransaction(db, (trx, at) => writeImpExposure(trx, id, at, exposure));
}
