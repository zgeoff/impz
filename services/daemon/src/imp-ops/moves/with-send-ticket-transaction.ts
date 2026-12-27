import { commitImpWrites } from '../../platform/db/observe-imp-writes';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

// Runs one write of the sender's tickets at one instant: the clock is read once, after the
// transaction holds the database, for every expiry check and stamp inside it. A read taken before
// the database is free would be stale by the time the transaction runs.
export async function withSendTicketTransaction<T>(
  deps: Readonly<{ db: ImpDatabase; now: () => number }>,
  run: (trx: ImpTransaction, nowMs: number) => Promise<T>,
): Promise<T> {
  const result = await commitImpWrites(deps.db, (trx) => run(trx, deps.now()));

  deps.db.log.changes.notify();

  return result;
}
