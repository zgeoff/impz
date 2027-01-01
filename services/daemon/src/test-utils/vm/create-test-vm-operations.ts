import { onTestFinished } from 'bun:test';
import {
  createChangeSignal,
  createOperationRunner,
  readOperation,
  readOperationsOfKind,
} from '@impz/durable';
import type { JsonValue, Operation, OperationDefinition, OperationRunner } from '@impz/durable';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { createImage } from '../../services/images/storage/create-image';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { createImp } from '../platform/create-imp';
import { seedImpFact } from '../platform/seed-imp-fact';

// The durable work of a runtime under test, on a database of its own that opens when a first
// operation needs it and closes with the test.
export interface TestVmOperations {
  readonly createRunner: (
    definitions: readonly OperationDefinition<JsonValue, ImpTransaction>[],
  ) => OperationRunner<ImpTransaction>;
  readonly readOperation: (id: string) => Promise<Operation | null>;
  readonly readOperationsOfKind: (kind: string) => Promise<readonly Operation[]>;
  readonly now: () => number;

  // an imp that sleeps, which a wake of that ID commits as running
  readonly seedSleepingImp: (impId: string) => Promise<void>;
  readonly readImp: (impId: string) => Promise<ImpRecord | undefined>;
}

export function createTestVmOperations(): TestVmOperations {
  const opened: { db: Promise<ImpDatabase> | null } = { db: null };

  const openDb = (): Promise<ImpDatabase> => {
    if (opened.db === null) {
      const db = openMigratedCopy(Date.now);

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
    seedSleepingImp: async (impId) => {
      const db = await openDb();
      const image = await createImage(db, buildMockNewImage());

      await createImp(
        db,
        buildMockNewImp({ id: impId, imageName: image.name, imageArtifactId: image.id }),
      );

      await seedImpFact(db, impId, {
        kind: 'running',
        how: 'booted',
        vmID: 'v_slept',
        bootID: null,
        cause: 'start',
        firecrackerVersion: 'v1.17.0',
        identityReset: false,
        detail: {},
      });

      await seedImpFact(db, impId, {
        kind: 'sleeping',
        vmID: 'v_slept',
        detail: {},
        sleptAt: new Date(db.log.now()),
      });
    },
    createRunner: (definitions) =>
      createOperationRunner({
        pause: () => Promise.resolve(),
        ids: buildTimeSortedIds(),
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
    readOperationsOfKind: async (kind) => {
      const db = await openDb();

      return readOperationsOfKind(db, kind);
    },
  };
}
