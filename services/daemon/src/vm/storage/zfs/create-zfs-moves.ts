import { join } from 'node:path';
import { getErrorMessage } from '@impz/shared';
import type { MoveSource, StorageBackend } from '../storage-backend';
import type { ZfsKeys } from './create-zfs-keys';
import type { ZfsCommands, ZfsEntry } from './zfs-commands';

interface ZfsMoveContext {
  readonly zfs: ZfsCommands;
  readonly datasets: { readonly staging: string };
  readonly runSerial: <T>(task: () => Promise<T>) => Promise<T>;
  readonly listAll: () => Promise<ZfsEntry[]>;
  readonly setupMount: (name: string, directory: string, isReadOnly?: boolean) => Promise<void>;
  readonly removeMount: (directory: string) => Promise<void>;
  readonly removeMountDir: (directory: string) => void;
  readonly buildStagingDir: (name: string) => string;
  readonly keys: Pick<ZfsKeys, 'ensureBases' | 'resolveSnapshot'>;
  readonly rootfsFile: string;
}

interface MoveClone {
  readonly name: string;
  readonly directory: string;
  isDestroyed: boolean;
}

export function createZfsMoves(ctx: ZfsMoveContext): Pick<StorageBackend, 'openMoveSource'> {
  const openMoveFiles = async (snapshots: readonly string[]): Promise<MoveSource> => {
    const moveId = Bun.randomUUIDv7();
    const clones: MoveClone[] = [];

    // Tries every clone, and keeps each one it could not remove for the next close, which skips
    // the destroy of a clone whose destroy went through.
    const removeClones = async () => {
      await ctx.runSerial(async () => {
        const failures: string[] = [];

        for (const clone of clones.toReversed()) {
          try {
            if (!clone.isDestroyed) {
              await ctx.removeMount(clone.directory);
              await ctx.zfs.destroy(clone.name);

              clone.isDestroyed = true;
            }

            ctx.removeMountDir(clone.directory);
            clones.splice(clones.indexOf(clone), 1);
          } catch (error) {
            failures.push(`${clone.name}: ${getErrorMessage(error)}`);
          }
        }

        if (failures.length > 0) {
          throw new Error(`the move's clones could not be removed: ${failures.join('; ')}`);
        }
      });
    };

    try {
      await ctx.runSerial(async () => {
        for (const [index, snapshot] of snapshots.entries()) {
          const name = `${ctx.datasets.staging}/mv-${moveId}-${String(index)}`;
          const directory = ctx.buildStagingDir(name);

          await ctx.zfs.clone(snapshot, name, { readonly: 'on' });

          clones.push({ name, directory, isDestroyed: false });

          await ctx.setupMount(name, directory, true);
        }
      });
    } catch (error) {
      await removeClones();

      throw error;
    }

    return {
      checkpointPaths: clones.map((clone) => join(clone.directory, ctx.rootfsFile)),
      close: removeClones,
    };
  };

  return {
    // reads each checkpoint from a read-only clone of its snapshot, and never the imp's live disk
    openMoveSource: async (checkpoints) => {
      const entries = await ctx.runSerial(async () => {
        await ctx.keys.ensureBases(checkpoints.map((checkpoint) => checkpoint.key));

        return ctx.listAll();
      });

      return openMoveFiles(
        checkpoints.map((checkpoint) => ctx.keys.resolveSnapshot(entries, checkpoint.key)),
      );
    },
  };
}
