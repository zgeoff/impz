import { join } from 'node:path';
import type { MoveSource, StorageBackend } from '../storage-backend';
import type { ZfsKeys } from './create-zfs-keys';
import type { ZfsCommands, ZfsEntry } from './zfs-commands';

interface ZfsMoveContext {
  readonly zfs: ZfsCommands;
  readonly datasets: { readonly staging: string };
  readonly heldSnapshots: Set<string>;
  readonly runSerial: <T>(task: () => Promise<T>) => Promise<T>;
  readonly runSnapshot: <T>(task: () => Promise<T>) => Promise<T>;
  readonly listAll: () => Promise<ZfsEntry[]>;
  readonly setupMount: (name: string, directory: string, isReadOnly?: boolean) => Promise<void>;
  readonly removeMount: (directory: string) => Promise<void>;
  readonly removeMountDir: (directory: string) => void;
  readonly buildDiskName: (impId: string) => string;
  readonly buildStagingDir: (name: string) => string;
  readonly keys: Pick<ZfsKeys, 'ensureBases' | 'resolveSnapshot'>;
  readonly rootfsFile: string;
}

export function createZfsMoves(ctx: ZfsMoveContext): Pick<StorageBackend, 'openMoveSource'> {
  const openMoveFiles = async (
    snapshots: readonly string[],
    removeMoveSnapshot: () => Promise<void>,
  ): Promise<MoveSource> => {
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

      await removeMoveSnapshot();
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

    const paths = clones.map((clone) => join(clone.directory, ctx.rootfsFile));

    return {
      checkpointPaths: paths.slice(0, -1),
      diskPath: paths.at(-1) ?? '',
      close: removeClones,
    };
  };

  return {
    openMoveSource: async (impId, checkpoints) => {
      const disk = `${ctx.buildDiskName(impId)}@mv-${Bun.randomUUIDv7()}`;

      await ctx.runSnapshot(() => ctx.zfs.snapshot(disk));

      ctx.heldSnapshots.add(disk);

      const removeMoveSnapshot = async () => {
        ctx.heldSnapshots.delete(disk);

        await ctx.runSerial(() => ctx.zfs.destroyDeferred(disk));
      };

      try {
        const entries = await ctx.runSerial(async () => {
          await ctx.keys.ensureBases(checkpoints.map((checkpoint) => checkpoint.key));

          return ctx.listAll();
        });

        const wanted = new Map<string, string | null>([
          ...checkpoints.map((checkpoint): [string, string] => [
            ctx.keys.resolveSnapshot(entries, checkpoint.key),
            checkpoint.id,
          ]),
          [disk, null],
        ]);

        return await openMoveFiles([...wanted.keys()], removeMoveSnapshot);
      } catch (error) {
        await removeMoveSnapshot();

        throw error;
      }
    },
  };
}
