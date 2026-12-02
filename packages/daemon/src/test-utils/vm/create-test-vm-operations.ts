import { Database } from 'bun:sqlite';
import { onTestFinished } from 'bun:test';
import { createChangeSignal, createOperationRunner, readOperation } from '@impz/durable';
import { openDatabase } from '../../platform/db/open-database';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { VmOperations } from '../../vm/runtime/vm-operations';

// The durable work of a runtime under test, on a database of its own that opens when a first
// operation needs it and closes with the test.
export function createTestVmOperations(): VmOperations {
  const opened: { db: Promise<ImpDatabase> | null } = { db: null };

  const openDb = (): Promise<ImpDatabase> => {
    if (opened.db === null) {
      const db = openDatabase(new Database(':memory:'));

      opened.db = db;

      onTestFinished(async () => {
        const open = await db;

        await open.destroy();
      });
    }

    return opened.db;
  };

  const runInTransaction = async <T>(run: (trx: ImpTransaction) => Promise<T>): Promise<T> => {
    const db = await openDb();

    return db.transaction().execute(run);
  };

  return {
    createRunner: (definitions) =>
      createOperationRunner({
        withTransaction: runInTransaction,
        definitions,
        changes: createChangeSignal(),
        now: Date.now,
        log: { warning: () => {} },
      }),
    readOperation: async (id) => {
      const db = await openDb();

      return readOperation(db, id);
    },
  };
}
