import type { ImpRecord, NewImp } from '../../platform/db/list-imps';
import { writeImpRow } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';

export function createImp(db: ImpDatabase, imp: NewImp): Promise<ImpRecord> {
  return withImpTransaction(db, (trx, at) => writeImpRow(trx, imp, at));
}
