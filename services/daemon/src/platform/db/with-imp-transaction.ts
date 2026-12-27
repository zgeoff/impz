import type { Transaction } from 'kysely';
import type { DB } from './db';
import { commitImpWrites } from './observe-imp-writes';
import type { ImpDatabase } from './open-database';

export type ImpTransaction = Transaction<DB>;

// Each write that appends an event runs here: the readers of the log learn of the event only
// once its row is committed. `at` is impd's clock once the transaction holds the database, the time
// of its events; a read taken while another transaction holds it would be stale.
export async function withImpTransaction<T>(
  db: ImpDatabase,
  run: (trx: ImpTransaction, at: number) => Promise<T>,
): Promise<T> {
  const result = await commitImpWrites(db, (trx) => run(trx, db.log.now()));

  db.log.changes.notify();

  return result;
}
