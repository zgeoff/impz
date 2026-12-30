import { readOpenOperations } from '@impz/durable';
import type { DurableQueries } from '@impz/durable';
import { CREATE_KIND } from '../../platform/db/operations/constants';

// the IDs of the imps that an open create is still making, one that is undoing included
export async function readOpenCreateImps(db: DurableQueries): Promise<ReadonlySet<string>> {
  const open = await readOpenOperations(db, { kind: CREATE_KIND });

  return new Set(open.flatMap((each) => (each.targetId === null ? [] : [each.targetId])));
}
