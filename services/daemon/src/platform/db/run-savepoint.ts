import { sql } from 'kysely';
import type { ImpTransaction } from './open-database';

// Runs part of a transaction that can fail alone: a throw takes back only what `work` wrote, and
// `onRollback` runs before the rows go back.
export async function runSavepoint<T>(
  trx: ImpTransaction,
  work: () => Promise<T>,
  onRollback: () => void,
): Promise<T> {
  await sql`savepoint part_rows`.execute(trx);

  try {
    return await work();
  } catch (error) {
    onRollback();

    await sql`rollback to part_rows`.execute(trx);

    throw error;
  } finally {
    await sql`release part_rows`.execute(trx);
  }
}
