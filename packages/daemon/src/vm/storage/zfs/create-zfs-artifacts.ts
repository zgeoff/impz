import { join } from 'node:path';
import { buildArtifactsDir } from '../build-imp-paths';
import { countTreeBytes } from '../count-tree-bytes';
import { requireStorageKey } from '../require-storage-key';
import { resolveArtifactPartPath } from '../resolve-artifact-part-path';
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
  readonly buildDiskName: (impId: string) => string;
}

type ZfsArtifacts = Pick<
  StorageBackend,
  'writeArtifactTree' | 'captureArtifactDisk' | 'renameArtifact' | 'openPart' | 'removeArtifact'
>;

// A removal destroys the dataset outright and fails while the destroy fails, so the files that
// remain are never reported gone.
export function createZfsArtifacts(ctx: ZfsArtifactContext): ZfsArtifacts {
  const buildName = (key: string): string => `${ctx.parent}/${requireStorageKey(key)}`;

  const buildDir = (key: string): string =>
    join(buildArtifactsDir(ctx.dataDir), requireStorageKey(key));

  const removeDataset = async (key: string): Promise<void> => {
    const entries = await ctx.listAll();

    if (!entries.some((entry) => entry.name === buildName(key))) {
      return;
    }

    await ctx.removeMount(buildDir(key));

    ctx.removeMountDir(buildDir(key));

    await ctx.zfs.destroy(buildName(key));
  };

  return {
    writeArtifactTree: async (key, write) => {
      await ctx.runSerial(async () => {
        await removeDataset(key);

        await ctx.zfs.create(buildName(key));
        await ctx.setupMount(buildName(key), buildDir(key));
      });

      await write(buildDir(key));

      return countTreeBytes(buildDir(key));
    },

    // The caller holds the guest's freeze, so the capture takes the snapshot lane only and never
    // waits on a restore or a removal.
    captureArtifactDisk: async (key, impId) => {
      const name = buildName(key);
      const snapshot = `${ctx.buildDiskName(impId)}@fork-${Bun.randomUUIDv7()}`;

      await ctx.runSnapshot(async () => {
        await ctx.zfs.snapshot(snapshot);

        try {
          await ctx.zfs.clone(snapshot, name);
        } finally {
          // ZFS keeps a snapshot marked for deferred destroy while its clone needs it.
          await ctx.zfs.destroyDeferred(snapshot);
        }

        await ctx.setupMount(name, buildDir(key));
      });

      return countTreeBytes(buildDir(key));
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

    // the dataset is mounted at the key's folder, so a read needs neither lock
    openPart: (key, part) =>
      new Promise((resolve) => {
        resolve(resolveArtifactPartPath(buildDir(key), part));
      }),

    removeArtifact: (key) => ctx.runSerial(() => removeDataset(key)),
  };
}
