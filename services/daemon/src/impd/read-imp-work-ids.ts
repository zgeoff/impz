import { readOpenOperations } from '@impz/durable';
import type { ImpQueries } from '../platform/db/open-database';

export async function readImpWorkIds(db: ImpQueries): Promise<ReadonlySet<string>> {
  const open = await readOpenOperations(db);

  return new Set(open.flatMap((work) => (work.targetId === null ? [] : [work.targetId])));
}
