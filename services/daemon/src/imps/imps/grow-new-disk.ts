import { updateImpDisk } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { growDiskFile, readFileBytes } from './grow-disk-file';
import { growStoppedFilesystem } from './grow-stopped-filesystem';
import type { ImpHost, ImpVms } from './imp-context';

interface NewDiskSize {
  readonly diskBytes: number | undefined;
  readonly isGrowPending: boolean;
}

// Grows a new imp's disk from its image's size to its own, and stores the size it ended with
export async function growNewDisk(
  context: ImpHost & ImpVms,
  imp: Pick<ImpRecord, 'id' | 'name'>,
  size: NewDiskSize,
): Promise<void> {
  const paths = context.findPaths(imp.id);
  const cloneBytes = readFileBytes(paths.disk);

  const sizedBytes = await growDiskFile(context.disk, imp.id, size.diskBytes ?? 0);

  if (sizedBytes > cloneBytes) {
    await growStoppedFilesystem(context, imp.name, paths.disk);
  }

  await updateImpDisk(context.db, imp.id, {
    diskBytes: sizedBytes,
    isGrowPending: size.isGrowPending,
  });
}
