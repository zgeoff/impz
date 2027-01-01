import type { ImpRecord, NewImp } from '../../core/rows/list-imps';
import { writeImpRow } from '../../core/rows/list-imps';
import { withImpTransaction } from '../../core/rows/with-imp-transaction';
import type { ImpDatabase } from '../../platform/db/open-database';

export function createImp(db: ImpDatabase, imp: NewImp): Promise<ImpRecord> {
  return withImpTransaction(db, (trx, at) => writeImpRow(trx, imp, at));
}
