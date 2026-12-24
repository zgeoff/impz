import { statSync } from 'node:fs';
import { getErrorMessage } from '@impz/shared';
import type { DiskSwap, StorageBackend } from '../storage-backend';
import type { ZfsCommands } from './zfs-commands';

interface ZfsDiskStageContext {
  readonly zfs: ZfsCommands;
  readonly runSerial: <T>(task: () => Promise<T>) => Promise<T>;
  readonly readOrigin: (key: string) => Promise<string>;
  readonly setupMount: (name: string, directory: string) => Promise<void>;
  readonly removeMount: (directory: string) => Promise<void>;
  readonly removeDataset: (name: string) => Promise<void>;
  readonly startReclaim: () => void;
  readonly buildDiskName: (impId: string) => string;
  readonly buildDiskDir: (impId: string) => string;
  readonly buildStageName: (operationId: string) => string;

  // gives a disk that was fetched from a set the name that an imp's disk has
  readonly renameFetchedDisk: (impId: string) => void;
  readonly resolveDisk: (impId: string) => string;
}

export function createZfsDiskStages(
  ctx: Readonly<ZfsDiskStageContext>,
): Pick<StorageBackend, 'writeDiskStage' | 'removeDiskStage' | 'commitDiskStage'> {
  const zfs = ctx.zfs;

  const probeDataset = async (name: string): Promise<boolean> => {
    const entries = await zfs.listIfPresent(name);

    return entries.length > 0;
  };

  const removeStage = async (operationId: string): Promise<void> => {
    const staged = ctx.buildStageName(operationId);

    const isStaged = await probeDataset(staged);

    if (isStaged) {
      await zfs.destroy(staged);
    }
  };

  // Takes the old disk's dataset out of the way. A failure that left it in place leaves it mounted.
  const removeOldDisk = async (impId: string): Promise<string | null> => {
    const disk = ctx.buildDiskName(impId);

    try {
      await ctx.removeMount(ctx.buildDiskDir(impId));
      await ctx.removeDataset(disk);

      return null;
    } catch (error) {
      const isInPlace = await probeDataset(disk);

      if (!isInPlace) {
        throw error;
      }

      await ctx.setupMount(disk, ctx.buildDiskDir(impId));

      return getErrorMessage(error);
    }
  };

  const runSwap = async (impId: string, operationId: string): Promise<DiskSwap> => {
    const disk = ctx.buildDiskName(impId);
    const staged = ctx.buildStageName(operationId);

    const isStaged = await probeDataset(staged);
    const hasDisk = await probeDataset(disk);

    if (isStaged && hasDisk) {
      const failure = await removeOldDisk(impId);

      if (failure !== null) {
        return { kind: 'unchanged', why: failure };
      }
    }

    if (isStaged) {
      await zfs.rename(staged, disk);
    }

    if (!isStaged && !hasDisk) {
      return { kind: 'unsettled', why: `${disk} and its stage are both gone` };
    }

    await ctx.setupMount(disk, ctx.buildDiskDir(impId));

    ctx.renameFetchedDisk(impId);

    return { kind: 'swapped', diskBytes: statSync(ctx.resolveDisk(impId)).size };
  };

  return {
    // a ZFS promote can move a checkpoint's snapshot to another dataset, so the lookup is serial
    writeDiskStage: (_impId, operationId, key) =>
      ctx.runSerial(async () => {
        const origin = await ctx.readOrigin(key);

        await removeStage(operationId);

        await zfs.clone(origin, ctx.buildStageName(operationId));
      }),

    removeDiskStage: (_impId, operationId) => ctx.runSerial(() => removeStage(operationId)),

    commitDiskStage: async (impId, operationId) => {
      const swap = await ctx.runSerial(() => runSwap(impId, operationId));

      ctx.startReclaim();

      return swap;
    },
  };
}
