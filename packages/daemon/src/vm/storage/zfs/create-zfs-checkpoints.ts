import { getErrorMessage } from '@impz/shared';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { StorageBackend } from '../storage-backend';
import { CHECKPOINT_SNAPSHOT, getChildId, getSnapshotId, listChildren } from './zfs-commands';
import type { ZfsCommands, ZfsEntry } from './zfs-commands';

interface ZfsCheckpointContext {
  readonly zfs: ZfsCommands;
  readonly runSerial: <T>(task: () => Promise<T>) => Promise<T>;
  readonly listAll: () => Promise<ZfsEntry[]>;
  readonly readOrigin: (key: string) => Promise<string>;
  readonly setupMount: (name: string, directory: string, isReadOnly?: boolean) => Promise<void>;
  readonly removeMount: (directory: string) => Promise<void>;
  readonly removeDataset: (name: string) => Promise<void>;
  readonly startReclaim: () => void;
  readonly buildDiskName: (impId: string) => string;
  readonly buildDiskDir: (impId: string) => string;
  readonly buildRestoreName: (impId: string) => string;
  readonly disksDataset: string;
}

export function createZfsCheckpoints(
  ctx: ZfsCheckpointContext,
): Pick<StorageBackend, 'restoreImpDisk' | 'readDiskOrigins'> {
  const resolveFailedSwap = async (impId: string): Promise<void> => {
    try {
      const entries = await ctx.listAll();

      const names = new Set(entries.map((entry) => entry.name));

      if (!names.has(ctx.buildDiskName(impId))) {
        await ctx.zfs.rename(ctx.buildRestoreName(impId), ctx.buildDiskName(impId));
      } else if (names.has(ctx.buildRestoreName(impId))) {
        await ctx.zfs.destroy(ctx.buildRestoreName(impId));
      }

      await ctx.setupMount(ctx.buildDiskName(impId), ctx.buildDiskDir(impId));
    } catch (error) {
      getImpdLogger('zfs').warning('{impId}: the disk swap failed and so did its repair: {error}', {
        impId,
        error: getErrorMessage(error),
      });
    }
  };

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

    restoreImpDisk: async (impId, key, halt) => {
      const staged = ctx.buildRestoreName(impId);

      await ctx.runSerial(async () => {
        const snapshot = await ctx.readOrigin(key);
        const entries = await ctx.listAll();

        if (entries.some((entry) => entry.name === staged)) {
          await ctx.zfs.destroy(staged);
        }

        await ctx.zfs.clone(snapshot, staged);
      });

      const halted = await halt().catch(async (error: unknown) => {
        try {
          await ctx.runSerial(() => ctx.zfs.destroy(staged));
        } catch (destroyError) {
          getImpdLogger('zfs').warning('could not drop {staged}: {error}', {
            staged,
            error: getErrorMessage(destroyError),
          });
        }

        throw error;
      });

      await ctx.runSerial(async () => {
        await ctx.removeMount(ctx.buildDiskDir(impId));

        try {
          await ctx.removeDataset(ctx.buildDiskName(impId));
          await ctx.zfs.rename(staged, ctx.buildDiskName(impId));
        } catch (error) {
          await resolveFailedSwap(impId);

          throw error;
        }

        await ctx.setupMount(ctx.buildDiskName(impId), ctx.buildDiskDir(impId));
      });

      ctx.startReclaim();

      return halted;
    },
  };
}
