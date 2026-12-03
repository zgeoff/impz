import { Database } from 'bun:sqlite';
import { onTestFinished } from 'bun:test';
import { createChangeSignal, createOperationRunner, readOperation } from '@impz/durable';
import { createImage } from '../../platform/db/create-image';
import { createImp, readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { openDatabase } from '../../platform/db/open-database';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readSpentMemoryAt } from '../../platform/db/read-spent-memory-at';
import { updateImpState } from '../../platform/db/update-imp-state';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { VmOperations } from '../../vm/runtime/vm-operations';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { buildMockNewImp } from '../imps/build-mock-new-imp';

// The durable work of a runtime under test, on a database of its own that opens when a first
// operation needs it and closes with the test.
interface TestVmOperations extends VmOperations {
  // an imp that sleeps, which a wake of that ID commits as running
  readonly seedSleepingImp: (impId: string) => Promise<void>;
  readonly readImp: (impId: string) => Promise<ImpRecord | undefined>;
  readonly readSpentMemoryAt: (impId: string) => Promise<number | null>;
}

export function createTestVmOperations(): TestVmOperations {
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
    now: Date.now,
    readImp: async (impId) => {
      const db = await openDb();

      return readImpById(db, impId);
    },
    readSpentMemoryAt: async (impId) => {
      const db = await openDb();

      return readSpentMemoryAt(db, impId);
    },
    seedSleepingImp: async (impId) => {
      const db = await openDb();
      const image = await createImage(db, buildMockNewImage());

      await createImp(
        db,
        buildMockNewImp({ id: impId, imageName: image.name, imageArtifactId: image.id }),
      );

      await updateImpState(db, impId, { reason: 'booted', state: 'running', vmId: 'v_slept' });
      await updateImpState(db, impId, { reason: 'slept', state: 'sleeping', vmId: null });
    },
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
