import type { StorageBackend } from '../storage-backend';
import { CHECKPOINT_SNAPSHOT, getChildId, getSnapshotId, listChildren } from './zfs-commands';
import type { ZfsEntry } from './zfs-commands';

interface ZfsCheckpointContext {
  readonly runSerial: <T>(task: () => Promise<T>) => Promise<T>;
  readonly listAll: () => Promise<ZfsEntry[]>;
  readonly disksDataset: string;
}

export function createZfsCheckpoints(
  ctx: ZfsCheckpointContext,
): Pick<StorageBackend, 'readDiskOrigins'> {
  return {
    // a promote moves a snapshot to another dataset, so the listing is serial
    readDiskOrigins: () =>
      ctx.runSerial(async () => {
        const entries = await ctx.listAll();

        return listChildren(entries, ctx.disksDataset).flatMap((disk) =>
          disk.origin !== null && CHECKPOINT_SNAPSHOT.test(disk.origin)
            ? [
                {
                  impId: getChildId(disk.name, ctx.disksDataset),
                  checkpointId: getSnapshotId(disk.origin),
                },
              ]
            : [],
        );
      }),
  };
}
