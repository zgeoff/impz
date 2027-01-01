import { existsSync, lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import { requireArtifactPublication } from '../../../core/drivers/disk/build-arrival-keys';
import type { CommandRunner } from '../../../platform/process/command-runner';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { cloneMemoryFile } from '../clone-memory-file';
import { LEGACY_SLEEP_FILES } from '../constants';
import { countTreeBytes } from '../count-tree-bytes';
import { diskDeadline } from '../disk-deadline';
import { parseStorageKey } from '../parse-storage-key';
import { readPartFileState } from '../read-part-file-state';
import { resolveArtifactPartPath } from '../resolve-artifact-part-path';
import type { StorageBackend } from '../storage-backend';
import type { ZfsKeys } from './create-zfs-keys';
import type { WithHeldSnapshot } from './types';
import { listCheckpointSnapshots } from './zfs-commands';
import type { ZfsCommands, ZfsEntry } from './zfs-commands';

interface ZfsArtifactContext {
  readonly zfs: ZfsCommands;
  readonly run: CommandRunner;
  readonly keys: ZfsKeys;
  readonly runSerial: <T>(task: () => Promise<T>) => Promise<T>;
  readonly runSnapshot: <T>(task: () => Promise<T>) => Promise<T>;
  readonly withHeldSnapshot: WithHeldSnapshot;
  readonly listAll: () => Promise<ZfsEntry[]>;
  readonly setupMount: (name: string, directory: string) => Promise<void>;
  readonly removeMount: (directory: string) => Promise<void>;
  readonly removeMountDir: (directory: string) => void;

  // unmounts every dataset under this one, wherever it is mounted
  readonly removeMountsUnder: (name: string) => Promise<void>;
  readonly removeDataset: (name: string) => Promise<void>;
  readonly startReclaim: () => void;
  readonly buildDiskName: (impId: string) => string;

  // the dataset that holds one child dataset per new artifact
  readonly artifactsDataset: string;
  readonly writeToDisk: (paths: readonly string[]) => Promise<void>;
}

const RELEASE_TIMEOUT_MS = 2000;

type ZfsArtifacts = Pick<
  StorageBackend,
  | 'openArtifactTree'
  | 'readCloneAllocation'
  | 'writeArtifactTree'
  | 'captureArtifactDisk'
  | 'renameArtifact'
  | 'openStage'
  | 'cloneMemory'
  | 'openPart'
  | 'readPartState'
  | 'removeArtifact'
  | 'readArtifactKeys'
>;

// A removal marks `@base` for deferred destroy: an imp's disk cloned from it keeps the snapshot,
// and the reclaim destroys the dataset once the last clone is gone. A migrated checkpoint is a
// snapshot of an imp's disk, and its removal marks that snapshot.
export function createZfsArtifacts(ctx: ZfsArtifactContext): ZfsArtifacts {
  const keys = ctx.keys;

  const removeDatasetOf = async (name: string, directory: string): Promise<void> => {
    const entries = await ctx.zfs.listIfPresent(name);

    if (entries.length === 0) {
      return;
    }

    await ctx.removeMount(directory);

    ctx.removeMountDir(directory);

    // An older release left the dataset of a `zfs recv` as a child of its staging. Nothing clones
    // from staging, so it goes whole, where a retired child would keep an unmarked `@base` that no
    // reclaim removes.
    if (entries.some((entry) => entry.name.startsWith(`${name}/`))) {
      await ctx.removeMountsUnder(name);
      await ctx.zfs.destroyRecursive(name);

      return;
    }

    if (entries.some((entry) => entry.name === `${name}@base` && !entry.deferDestroy)) {
      await ctx.zfs.destroyDeferred(`${name}@base`);
    }

    await ctx.removeDataset(name);
  };

  const removeStaged = async (key: string): Promise<void> => {
    await removeDatasetOf(keys.buildArtifactName(key), keys.buildArtifactDir(key));
  };

  const openArtifactTree: StorageBackend['openArtifactTree'] = async (key, base) => {
    requireArtifactPublication(null, key);

    await ctx.runSerial(async () => {
      await removeStaged(key);

      const name = keys.buildArtifactName(key);

      if (base === undefined) {
        await ctx.zfs.create(name);
      } else {
        const origin = await keys.readOrigin(base);

        await ctx.zfs.clone(origin, name);
      }

      const directory = keys.buildArtifactDir(key);

      await ctx.setupMount(name, directory);

      if (base !== undefined) {
        const disk = resolveArtifactPartPath(directory, 'disk');
        const rootDisk = join(directory, 'rootfs.ext4');

        if (disk !== rootDisk && !existsSync(rootDisk)) {
          renameSync(disk, rootDisk);
        }
      }
    });

    return keys.buildArtifactDir(key);
  };

  const writeArtifactTree: StorageBackend['writeArtifactTree'] = async (key, write, base) => {
    const directory = await openArtifactTree(key, base);

    await write(directory);

    return countTreeBytes(keys.buildArtifactDir(key));
  };

  // The staged folder lives where the jail can write: in the imp's memory folder for a sleep, and in
  // the templates folder for a template build. The new artifact is a dataset of its own, so the
  // files cross by a block clone when the module can make one, and by a copy when it can't.
  const commitStage = async (from: string, to: string): Promise<void> => {
    const stage = keys.resolveKeyDirectory(from);

    if (!existsSync(stage)) {
      return;
    }

    await writeArtifactTree(to, async (directory) => {
      for (const part of ['vmstate', 'mem'] as const) {
        // With --sparse=always cp scans for zeros and skips copy_file_range across datasets.
        await cloneMemoryFile(join(stage, part), join(directory, part), ctx.run, 'auto');
      }

      // The row that names the artifact follows, so the copies must reach the disk first.
      await ctx.writeToDisk([join(directory, 'vmstate'), join(directory, 'mem'), directory]);
    });

    rmSync(stage, { recursive: true, force: true });
  };

  return {
    openArtifactTree,
    readCloneAllocation: (key) =>
      ctx.runSerial(async () => {
        const usage = await ctx.zfs.readUsage(keys.buildArtifactName(key));

        return usage.used;
      }),
    writeArtifactTree,

    openStage: (key) =>
      new Promise((resolve) => {
        const directory = keys.resolveKeyDirectory(key);

        mkdirSync(directory, { recursive: true });
        resolve(directory);
      }),

    // The caller holds the guest's freeze, so the capture takes the snapshot lane only and never
    // waits on a restore or a removal.
    captureArtifactDisk: async (key, impId) => {
      requireArtifactPublication(null, key);

      const name = keys.buildArtifactName(key);
      const directory = keys.buildArtifactDir(key);
      const source = ctx.buildDiskName(impId);
      const prefix = `${source}@fork-`;
      const snapshot = `${prefix}${Bun.randomUUIDv7()}`;

      const copyDisk = async (): Promise<void> => {
        const existing = await ctx.zfs.listIfPresent(name);

        if (existing.length > 0) {
          const captured = existing.find((entry) => entry.name === name);

          if (captured?.origin?.startsWith(prefix) !== true) {
            throw new Error(`zfs: ${name} is not a capture of ${impId}`);
          }

          await ctx.setupMount(name, directory);

          return;
        }

        const before = await ctx.zfs.listIfPresent(source);

        if (before.some((entry) => entry.name === snapshot)) {
          throw new Error(`zfs: ${snapshot} exists already`);
        }

        try {
          await ctx.zfs.snapshot(snapshot);
          await ctx.zfs.clone(snapshot, name);
        } catch (error) {
          // A failed command may have made its snapshot. Only release the exact
          // name that was absent when this capture took the snapshot lane.
          const cleanup = await toSettledResult(
            diskDeadline.run(AbortSignal.timeout(RELEASE_TIMEOUT_MS), async () => {
              const after = await ctx.zfs.listIfPresent(source);

              if (
                after.some(
                  (entry) =>
                    entry.type === 'snapshot' && entry.name === snapshot && !entry.deferDestroy,
                )
              ) {
                await ctx.zfs.destroyDeferred(snapshot);
              }
            }),
          );

          if (cleanup.status === 'rejected') {
            getImpdLogger('zfs').warning(
              'could not release {snapshot} after failed capture: {error}',
              {
                snapshot,
                error: getErrorMessage(cleanup.reason),
              },
            );
          }

          throw error;
        }

        // Give the snapshot release and mount a separate deadline so a retry
        // finds the completed clone even when the capture expired.
        await diskDeadline.run(AbortSignal.timeout(RELEASE_TIMEOUT_MS), async () => {
          await ctx.zfs.destroyDeferred(snapshot);
          await ctx.setupMount(name, directory);
        });
      };

      await ctx.withHeldSnapshot(snapshot, () => ctx.runSnapshot(copyDisk));

      if (!lstatSync(resolveArtifactPartPath(directory, 'disk')).isFile()) {
        throw new Error(`zfs: ${name} has no captured disk`);
      }

      return countTreeBytes(directory);
    },

    renameArtifact: async (from, to) => {
      requireArtifactPublication(from, to);

      const fromKind = parseStorageKey(from).kind;

      if (fromKind === 'sleep-stage' || fromKind === 'template-stage') {
        await commitStage(from, to);

        return;
      }

      await ctx.runSerial(async () => {
        const entries = await ctx.listAll();

        const names = new Set(entries.map((entry) => entry.name));

        if (!names.has(keys.buildArtifactName(from))) {
          if (names.has(keys.buildArtifactName(to))) {
            await ctx.setupMount(keys.buildArtifactName(to), keys.buildArtifactDir(to));

            return;
          }

          throw new Error(`zfs: no artifact ${from} to rename`);
        }

        await ctx.removeMount(keys.buildArtifactDir(from));

        ctx.removeMountDir(keys.buildArtifactDir(from));

        await ctx.zfs.rename(keys.buildArtifactName(from), keys.buildArtifactName(to));
        await ctx.setupMount(keys.buildArtifactName(to), keys.buildArtifactDir(to));
      });
    },

    cloneMemory: (from, to) =>
      cloneMemoryFile(
        resolveArtifactPartPath(keys.resolveKeyDirectory(from), 'mem'),
        resolveArtifactPartPath(keys.resolveKeyDirectory(to), 'mem'),
        ctx.run,
        'auto',
      ),

    // the dataset is mounted at the key's folder, so a read needs neither lock
    openPart: (key, part) =>
      new Promise((resolve) => {
        resolve(resolveArtifactPartPath(keys.resolveKeyDirectory(key), part));
      }),

    readPartState: async (key, part) => {
      try {
        const parsed = parseStorageKey(key);

        // A migrated checkpoint is a snapshot with no folder, and the disk it holds is intact
        // while its snapshot is listed.
        if (parsed.kind === 'legacy-checkpoint') {
          const entries = await ctx.listAll().catch(() => null);

          if (entries === null) {
            return 'unreadable';
          }

          return listCheckpointSnapshots(entries, parsed.checkpointId).length === 1
            ? 'present'
            : 'missing';
        }

        return await readPartFileState(keys.resolveKeyDirectory(key), part);
      } catch {
        return 'missing';
      }
    },

    removeArtifact: async (key) => {
      const parsed = parseStorageKey(key);

      if (parsed.kind === 'legacy-sleep') {
        const directory = keys.resolveKeyDirectory(key);

        for (const name of LEGACY_SLEEP_FILES) {
          rmSync(join(directory, name), { force: true });
        }

        return;
      }

      if (parsed.kind === 'sleep-stage' || parsed.kind === 'template-stage') {
        rmSync(keys.resolveKeyDirectory(key), { recursive: true, force: true });

        return;
      }

      if (parsed.kind === 'legacy-template') {
        rmSync(keys.resolveKeyDirectory(key), { recursive: true, force: true });

        return;
      }

      if (parsed.kind === 'legacy-checkpoint') {
        await ctx.runSerial(async () => {
          const entries = await ctx.listAll();

          const snapshots = listCheckpointSnapshots(entries, parsed.checkpointId);

          if (snapshots.length > 1) {
            throw new Error(
              `zfs: ${String(snapshots.length)} snapshots are named ${parsed.checkpointId}`,
            );
          }

          const [snapshot] = snapshots;

          if (snapshot !== undefined && !snapshot.deferDestroy) {
            await ctx.zfs.destroyDeferred(snapshot.name);
          }
        });
      } else if (parsed.kind === 'legacy-image') {
        await ctx.runSerial(() =>
          removeDatasetOf(keys.buildImageName(parsed.digest), keys.buildImageDir(parsed.digest)),
        );
      } else {
        await ctx.runSerial(() => removeStaged(key));
      }

      ctx.startReclaim();
    },

    readArtifactKeys: async (prefix) => {
      const entries = await ctx.listAll();

      const parent = `${ctx.artifactsDataset}/`;

      return entries.flatMap((entry) => {
        const key = entry.name.slice(parent.length);

        return entry.type === 'filesystem' &&
          entry.name.startsWith(parent) &&
          !key.includes('/') &&
          key.startsWith(prefix)
          ? [key]
          : [];
      });
    },
  };
}
