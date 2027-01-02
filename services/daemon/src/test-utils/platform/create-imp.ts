import type { ImpRecord, NewImp } from '../../core/rows/list-imps';
import { writeImpRow } from '../../core/rows/list-imps';
import { withImpTransaction } from '../../core/rows/with-imp-transaction';
import type { ImpDatabase } from '../../platform/db/open-database';
import { requireAnswer } from '../core/require-answer';

export function createImp(db: ImpDatabase, imp: NewImp): Promise<ImpRecord> {
  return withImpTransaction(db, async (trx, at) => {
    const written = await writeImpRow(trx, imp, at);

    return requireAnswer(written);
  });
}
