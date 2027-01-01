import { readOpenOperations } from '@impz/durable';
import type { DurableQueries } from '@impz/durable';
import type { ImpDatabase } from '../../../platform/db/open-database';

export const REMOVE_RECOVERY = 'The removal needs recovery before it can finish.';
export const REMOVE_KIND = 'imp.remove';

// A removal still owns the imp after its slot lease or disk disappears.
export function readOpenRemovals(db: DurableQueries) {
  return readOpenOperations(db, { kind: REMOVE_KIND });
}

// A removal can release the network before deleting its row. Keep that slot out of
// firewall and DNS rebuilds until a start puts the next owner's policy on it.
export async function readReleasedSlots(db: ImpDatabase): Promise<Set<number>> {
  const removals = await readOpenRemovals(db);

  const ids: string[] = [];

  for (const work of removals) {
    if (
      work.targetId !== null &&
      work.steps.some((step) => step.name === 'network' && step.state === 'succeeded')
    ) {
      ids.push(work.targetId);
    }
  }

  if (ids.length === 0) {
    return new Set();
  }

  // Once the row is gone the slot may already belong to another imp.
  const rows = await db.selectFrom('imps').select('slot').where('id', 'in', ids).execute();

  return new Set(rows.map((row) => row.slot));
}
