import invariant from 'tiny-invariant';
import type { ImpQueries } from '../../../platform/db/open-database';
import { removeSetHolds } from './remove-set-holds';

// Drops the index that a publish to `peer` stored under this name, and every row of its holder.
// Nothing happens for a name with no index. The caller owns the transaction.
export async function removeSetIndex(db: ImpQueries, name: string): Promise<void> {
  const index = await db
    .selectFrom('set_indexes')
    .select(['name', 'index_json', 'holder'])
    .where('name', '=', name)
    .executeTakeFirst();

  if (index !== undefined) {
    await removeSetHolds(db, index);

    const removed = await db.deleteFrom('set_indexes').where('name', '=', name).executeTakeFirst();

    invariant(removed.numDeletedRows === 1n, `set ${name}: its index was not removed`);
  }
}
