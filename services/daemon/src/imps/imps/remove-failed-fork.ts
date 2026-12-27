import { rmSync } from 'node:fs';
import type { HeldRecord } from '../../core/turns/types';
import { removeImp } from '../../platform/db/list-imps';
import type { ImpContext } from './imp-context';

type RemovalContext = Pick<ImpContext, 'db' | 'egress' | 'findPaths' | 'sessionLogs' | 'storage'>;

// Removes the `creating` imp of a memory fork whose operation ended with no memory for it. The
// operation's undo took the disk and the staged memory, so what is left is the row, its slot and
// its folders.
export async function removeFailedFork(
  context: RemovalContext,
  imp: Pick<HeldRecord, 'id' | 'slot'>,
): Promise<void> {
  const paths = context.findPaths(imp.id);

  context.sessionLogs.forgetImp(imp.id);

  await context.sessionLogs.waitForCloses(imp.id);
  await context.egress.releaseSlot(imp.slot);
  await context.storage.removeImpDisk(imp.id, []);

  rmSync(paths.directory, { recursive: true, force: true });
  rmSync(paths.snapshotDir, { recursive: true, force: true });

  await removeImp(context.db, imp.id);
}
