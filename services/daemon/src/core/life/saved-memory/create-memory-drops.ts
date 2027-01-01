import { rmSync } from 'node:fs';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { withImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { ImpPaths } from '../../../vm/storage/build-imp-paths';
import type { WriteWithFact } from '../../state/types';
import type { SleepMemory } from './types';

interface MemoryDropDeps {
  readonly db: ImpDatabase;
  readonly sleepMemory: Pick<SleepMemory, 'prepareDrop'>;
  readonly findPaths: (impID: string) => Pick<ImpPaths, 'snapshotDir'>;
}

export interface MemoryDrops {
  // The artifact loses its tag and the imp's hold in the write, so retention takes it. The imp's
  // snapshot folder goes now, with the record of the blocks its page handler served.
  readonly prepareMemoryDrop: (impID: string) => Promise<WriteWithFact>;
  readonly dropMemory: (impID: string, keptTemplateID?: string) => Promise<void>;
}

export function createMemoryDrops(deps: MemoryDropDeps): MemoryDrops {
  const prepareDrop = async (impID: string, keptTemplateID?: string): Promise<WriteWithFact> => {
    const write = await deps.sleepMemory.prepareDrop(impID, keptTemplateID);

    rmSync(deps.findPaths(impID).snapshotDir, { recursive: true, force: true });

    return write;
  };

  return {
    prepareMemoryDrop: (impID) => prepareDrop(impID),
    dropMemory: async (impID, keptTemplateID) => {
      const write = await prepareDrop(impID, keptTemplateID);

      await withImpTransaction(deps.db, write);
    },
  };
}
