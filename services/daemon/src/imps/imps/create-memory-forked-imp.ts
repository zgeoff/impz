import type { Imp } from '@impz/api';
import invariant from 'tiny-invariant';
import { toHeldRecord } from '../../core/turns/to-held-record';
import type { HeldRecord } from '../../core/turns/types';
import { readImpById, removeImp, updateImpDisk } from '../../platform/db/list-imps';
import { readFileBytes } from './grow-disk-file';
import type { ImpContext } from './imp-context';
import type { ImpPresenter } from './imp-presenter';

interface MemoryForkedImpParts {
  readonly context: ImpContext;
  readonly presenter: ImpPresenter;
  readonly imp: HeldRecord;
  readonly isDiskGrowPending: boolean;

  // forks the source's memory and disk into the imp, which sleeps after
  readonly memoryFork: (imp: HeldRecord) => Promise<void>;

  // what a refused fork gives back: the imp's slot and its files
  readonly releaseSlot: () => Promise<void>;
  readonly removeFiles: () => Promise<void>;
}

// Makes the `creating` imp from a running imp's memory and disk, in place of a disk copy and a boot.
// A fork that fails leaves nothing of the imp.
export async function createMemoryForkedImp(parts: Readonly<MemoryForkedImpParts>): Promise<Imp> {
  const context = parts.context;
  const imp = parts.imp;

  try {
    await parts.memoryFork(imp);

    await updateImpDisk(context.db, imp.id, {
      diskBytes: readFileBytes(context.findPaths(imp.id).disk),
      isGrowPending: parts.isDiskGrowPending,
    });
  } catch (error) {
    context.priorityNames.delete(imp.id);

    await parts.releaseSlot();
    await parts.removeFiles();

    await removeImp(context.db, imp.id);

    throw error;
  }

  const forked = await readImpById(context.db, imp.id);

  invariant(forked !== undefined, `imp ${imp.id} vanished while its memory was forked`);

  return parts.presenter.readApi(toHeldRecord(imp, forked));
}
