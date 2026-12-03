import { statSync } from 'node:fs';
import { join } from 'node:path';
import { buildArtifactsDir } from '../build-imp-paths';
import { countTreeBytes } from '../count-tree-bytes';
import type { StorageBackend } from '../storage-backend';
import type { ZfsCommands, ZfsEntry } from './zfs-commands';

interface ZfsArtifactContext {
  readonly zfs: ZfsCommands;
  readonly dataDir: string;

  // the dataset that holds one child per artifact
  readonly parent: string;
  readonly runSerial: <T>(task: () => Promise<T>) => Promise<T>;
  readonly runSnapshot: <T>(task: () => Promise<T>) => Promise<T>;
  readonly listAll: () => Promise<ZfsEntry[]>;
  readonly setupMount: (name: string, directory: string) => Promise<void>;
  readonly removeMount: (directory: string) => Promise<void>;
  readonly removeMountDir: (directory: string) => void;
  readonly removeDataset: (name: string) => Promise<void>;
  readonly startReclaim: () => void;
  readonly buildDiskName: (impId: string) => string;
  readonly rootfsFile: string;
}

type ZfsArtifacts = Pick<
  StorageBackend,
  'writeArtifactTree' | 'captureArtifactDisk' | 'renameArtifact' | 'removeArtifact'
>;

// An artifact is one dataset under the parent, mounted where its files are read, so a rename is a
// dataset rename and a removal retires the dataset for the reclaim to destroy.
export function createZfsArtifacts(ctx: ZfsArtifactContext): ZfsArtifacts {
  const buildName = (key: string): string => `${ctx.parent}/${key}`;
  const buildDir = (key: string): string => join(buildArtifactsDir(ctx.dataDir), key);

  const removeStaged = async (key: string): Promise<void> => {
    const entries = await ctx.listAll();

    if (!entries.some((entry) => entry.name === buildName(key))) {
      return;
    }

    await ctx.removeMount(buildDir(key));

    ctx.removeMountDir(buildDir(key));

    await ctx.removeDataset(buildName(key));
  };

  return {
    writeArtifactTree: async (key, write) => {
      await ctx.runSerial(async () => {
        await removeStaged(key);

        await ctx.zfs.create(buildName(key));
        await ctx.setupMount(buildName(key), buildDir(key));
      });

      await write(buildDir(key));

      return countTreeBytes(buildDir(key));
    },

    captureArtifactDisk: async (key, impId) => {
      const snapshot = `${ctx.buildDiskName(impId)}@fork-${Bun.randomUUIDv7()}`;

      await ctx.runSnapshot(async () => {
        await ctx.runSerial(() => removeStaged(key));
        await ctx.zfs.snapshot(snapshot);

        try {
          await ctx.zfs.clone(snapshot, buildName(key));
        } finally {
          // ZFS keeps a snapshot marked for deferred destroy while its clone needs it.
          await ctx.zfs.destroyDeferred(snapshot);
        }

        await ctx.setupMount(buildName(key), buildDir(key));
      });

      return statSync(join(buildDir(key), ctx.rootfsFile)).blocks * 512;
    },

    renameArtifact: (from, to) =>
      ctx.runSerial(async () => {
        const entries = await ctx.listAll();

        const names = new Set(entries.map((entry) => entry.name));

        if (!names.has(buildName(from))) {
          if (names.has(buildName(to))) {
            return;
          }

          throw new Error(`zfs: no artifact ${from} to rename`);
        }

        await ctx.removeMount(buildDir(from));

        ctx.removeMountDir(buildDir(from));

        await ctx.zfs.rename(buildName(from), buildName(to));
        await ctx.setupMount(buildName(to), buildDir(to));
      }),

    removeArtifact: async (key) => {
      await ctx.runSerial(() => removeStaged(key));

      ctx.startReclaim();
    },
  };
}
