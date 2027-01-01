import invariant from 'tiny-invariant';
import { removeImpRow } from '../../core/life/remove/remove-imp-row';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';

// The row alone, as the last step of a removal does it. False when no imp has the ID.
export function removeImp(db: ImpDatabase, id: string): Promise<boolean> {
  return withImpTransaction(db, async (trx, at) => {
    const imp = await readImpById(trx, id);

    invariant(imp?.claim === undefined, `imp ${id} is claimed`);

    return removeImpRow(trx, id, at);
  });
}
