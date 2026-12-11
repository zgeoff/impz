import { join } from 'node:path';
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

export function createZfsMoves(ctx: ZfsMoveContext): Pick<StorageBackend, 'openMoveSource'> {
  const openMoveFiles = async (snapshots: readonly string[]): Promise<MoveSource> => {
    const moveId = Bun.randomUUIDv7();
    const clones: { name: string; directory: string }[] = [];

    const removeClones = async () => {
      await ctx.runSerial(async () => {
        for (const clone of clones.splice(0).toReversed()) {
          await ctx.removeMount(clone.directory);
          await ctx.zfs.destroy(clone.name);

          ctx.removeMountDir(clone.directory);
        }
      });
    };

    try {
      await ctx.runSerial(async () => {
        for (const [index, snapshot] of snapshots.entries()) {
          const name = `${ctx.datasets.staging}/mv-${moveId}-${String(index)}`;
          const directory = ctx.buildStagingDir(name);

          await ctx.zfs.clone(snapshot, name, { readonly: 'on' });

          clones.push({ name, directory });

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
