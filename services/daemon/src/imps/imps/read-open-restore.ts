import { readOpenOperations } from '@impz/durable';
import type { Operation } from '@impz/durable';
import type { ImpQueries } from '../../platform/db/open-database';
import { RESTORE_KIND } from './restore-kind';

// The restore of the imp that has not ended. It holds the imp's lock while it runs, so one that is
// open once the lock is free waits for its next try.
export async function readOpenRestore(
  db: ImpQueries,
  impId: string,
): Promise<Operation | undefined> {
  const open = await readOpenOperations(db, { kind: RESTORE_KIND });

  return open.find((operation) => operation.targetId === impId);
}
