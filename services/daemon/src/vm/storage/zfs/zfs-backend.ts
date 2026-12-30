import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { match } from 'ts-pattern';
import type { CommandRunner, StreamRunner } from '../../../platform/process/command-runner';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { buildKeyedMutex } from '../../../platform/process/keyed-mutex';
import { readMounts as readHostMounts } from '../../../platform/process/read-mounts';
import { writeToDiskAsync } from '../../../platform/process/write-to-disk-async';
import {
  buildArtifactsDir,
  buildImagePaths,
  buildImpPaths,
  buildSnapshotPaths,
} from '../build-imp-paths';
import { createDiskCommand } from '../create-disk-command';
import { parseDiskStage } from '../parse-disk-stage';
import { parseStorageKey } from '../parse-storage-key';
import { printSweep } from '../print-sweep';
import type { DiskSource, StorageBackend } from '../storage-backend';
import { checkZfsVersions } from './check-zfs-versions';
import { createZfsArtifacts } from './create-zfs-artifacts';
import { createZfsBackups } from './create-zfs-backups';
import { createZfsCheckpoints } from './create-zfs-checkpoints';
import { createZfsDiskStages } from './create-zfs-disk-stages';
import { createZfsKeys } from './create-zfs-keys';
import { createZfsMoves } from './create-zfs-moves';
import { createZfsReclaim } from './create-zfs-reclaim';
import { createZfsStreams } from './create-zfs-streams';
import { createZfsSweep } from './create-zfs-sweep';
import { createZfsUsage } from './create-zfs-usage';
import { runDiskLane } from './run-disk-lane';
import type { WithHeldSnapshot } from './types';
import type { ZfsEntry } from './zfs-commands';
import {
  createZfsCommands,
  getChildId,
  listCheckpointSnapshots,
  listChildren,
  parseZfsMounts,
} from './zfs-commands';

const BLOCK_RECORDSIZE = '16K';

// ZFS needs free space to run a destroy on a full pool, so this much is held back;
// `zfs set refreservation=none <root>/reserve` frees it.
const RESERVE_SIZE = '1G';
const ROOTFS_FILE = 'rootfs.ext4';

export interface ZfsBackendDeps {
  readonly dataDir: string;
  readonly root: string;
  readonly run: CommandRunner;
  readonly streams: StreamRunner;
  readonly readMounts?: () => string;
  readonly readModuleVersion?: () => string | null;
  readonly isUiomoveBugAllowed?: boolean;
  readonly isKernelOopsed?: () => boolean;

  // flushes files and folders to the disk
  readonly writeToDisk?: (paths: readonly string[]) => Promise<void>;
}

export interface ZfsBackend extends StorageBackend {
  readonly waitForReclaim: () => Promise<void>;
}

export function createZfsBackend(deps: ZfsBackendDeps): ZfsBackend {
  const zfs = createZfsCommands(createDiskCommand(deps.run));
  const streams = deps.streams;

  const heldSnapshots = new Set<string>();

  // A sweep can run while a snapshot is in use, because snapshots take a lane of their own. The name
  // is held before the snapshot is made, so no listing shows a snapshot in use that is not held.
  const withHeldSnapshot: WithHeldSnapshot = async (name, task) => {
    heldSnapshots.add(name);

    try {
      return await task();
    } finally {
      heldSnapshots.delete(name);
    }
  };

  const readMounts = deps.readMounts ?? readHostMounts;
  const readModuleVersion = deps.readModuleVersion ?? readZfsModuleVersion;
  const isKernelOopsed = deps.isKernelOopsed ?? (() => false);

  // Snapshots of a frozen guest take a lane of their own, so a frozen guest never waits on a
  // reclaim or a restore.
  const mutex = buildKeyedMutex();
  const runSerial = <T>(task: () => Promise<T>) => runDiskLane(mutex, 'zfs', task);
  const runSnapshot = <T>(task: () => Promise<T>) => runDiskLane(mutex, 'snapshot', task);
  const host: { warnings: string[] } = { warnings: [] };

  const datasets = {
    mem: `${deps.root}/mem`,
    disks: `${deps.root}/disks`,
    images: `${deps.root}/images`,
    artifacts: `${deps.root}/artifacts`,
    retired: `${deps.root}/retired`,
    staging: `${deps.root}/staging`,
    reserve: `${deps.root}/reserve`,
  };

  const buildDiskName = (impId: string) => `${datasets.disks}/${impId}`;
  const buildRestoreName = (impId: string) => `${datasets.staging}/restore-${impId}`;

  const buildDiskDir = (impId: string) =>
    join(buildImpPaths(deps.dataDir, impId).directory, 'disk');

  const buildImageDir = (digest: string) => buildImagePaths(deps.dataDir, digest).directory;

  const buildStagingDir = (name: string) =>
    join(deps.dataDir, 'staging', name.slice(datasets.staging.length + 1));

  const resolveImpPaths = (impId: string) => ({
    ...buildImpPaths(deps.dataDir, impId),
    disk: join(buildDiskDir(impId), ROOTFS_FILE),
    ...buildSnapshotPaths(join(deps.dataDir, 'mem', impId)),
  });

  const listAll = () => zfs.list(deps.root);

  // the names that work mounted since each sweep in progress began
  const sweepMounts = new Set<Set<string>>();

  const setupMount = async (name: string, directory: string, isReadOnly = false): Promise<void> => {
    for (const names of sweepMounts) {
      names.add(name);
    }

    const mounted = parseZfsMounts(readMounts()).get(directory);

    if (mounted === name) {
      return;
    }

    if (mounted !== undefined) {
      throw new Error(`zfs: ${directory} has ${mounted} mounted, not ${name}`);
    }

    mkdirSync(directory, { recursive: true });

    await zfs.mount(name, directory, { isReadOnly });
  };

  const removeMount = async (directory: string): Promise<void> => {
    if (parseZfsMounts(readMounts()).has(directory)) {
      await zfs.unmount(directory);
    }
  };

  const removeMountsUnder = async (name: string): Promise<void> => {
    for (const [directory, source] of parseZfsMounts(readMounts())) {
      if (source.startsWith(`${name}/`)) {
        await zfs.unmount(directory);

        removeMountDir(directory);
      }
    }
  };

  const removeDataset = async (name: string): Promise<void> => {
    const retired = `${datasets.retired}/${Bun.randomUUIDv7()}`;

    await zfs.rename(name, retired);

    getImpdLogger('zfs').info('retired {name} as {retired}', { name, retired });
  };

  const reclaim = createZfsReclaim({
    zfs,
    datasets,
    runSerial,
    listAll,
    isKernelOopsed,
  });

  const keys = createZfsKeys({
    zfs,
    dataDir: deps.dataDir,
    datasets,
    listAll,
    resolveSnapshotDir: (impId) => resolveImpPaths(impId).snapshotDir,
  });

  // runs in the serial lane: a ZFS promote can move a checkpoint's snapshot to another dataset
  const readOrigin = (source: DiskSource): Promise<string> => {
    if (source.kind === 'artifact') {
      return keys.readOrigin(source.key);
    }

    if (source.kind === 'imp') {
      throw new Error('zfs: a fork of a live disk takes its own snapshot');
    }

    throw new Error('zfs: an empty disk has no origin');
  };

  const createMissingDatasets = async (): Promise<void> => {
    const entries = await listAll();

    const existing = new Set(entries.map((entry) => entry.name));

    const blocks = { recordsize: BLOCK_RECORDSIZE };

    const wanted: [string, Record<string, string>][] = [
      [datasets.mem, {}],
      [datasets.disks, blocks],
      [datasets.images, blocks],
      [datasets.artifacts, blocks],
      [datasets.staging, blocks],
      [datasets.retired, {}],
      [datasets.reserve, { refreservation: RESERVE_SIZE }],
    ];

    for (const [name, properties] of wanted) {
      if (!existing.has(name)) {
        await zfs.create(name, properties);
      }
    }
  };

  const removeStageMounts = async (dataset: string): Promise<void> => {
    for (const [directory, name] of parseZfsMounts(readMounts())) {
      if (name === dataset) {
        await zfs.unmount(directory);
      }
    }
  };

  const removeDiskStage = async (name: string, entries: readonly ZfsEntry[]) => {
    const tree = entries
      .filter(
        (entry) =>
          entry.type === 'filesystem' && (entry.name === name || entry.name.startsWith(`${name}/`)),
      )
      .toSorted((left, right) => right.name.length - left.name.length);

    for (const dataset of tree) {
      await removeStageMounts(dataset.name);
      await removeDataset(dataset.name);
    }

    removeMountDir(buildStagingDir(name));
  };

  const resolveStaging = async (openOperationIds: ReadonlySet<string>): Promise<void> => {
    const entries = await listAll();

    const names = new Set(entries.map((entry) => entry.name));

    // Newest first, because ZFS destroys a clone only before its origin.
    for (const staged of listChildren(entries, datasets.staging).toReversed()) {
      const key = getChildId(staged.name, datasets.staging);

      if (!/^(?:restore|image|bk|bkc|bki|mv)-.+$/u.test(key)) {
        await match(parseDiskStage(key, openOperationIds))
          .with(null, () => Promise.resolve())
          .with('open', () => setupMount(staged.name, buildStagingDir(staged.name)))
          .with('old', 'replacement', async () => {
            await removeDiskStage(staged.name, entries);
          })
          .exhaustive();

        continue;
      }

      const impId = staged.name.slice(buildRestoreName('').length);

      if (staged.name.startsWith(buildRestoreName('')) && !names.has(buildDiskName(impId))) {
        await zfs.rename(staged.name, buildDiskName(impId));

        getImpdLogger('zfs').info('finished the restore of {impId} that a crash cut short', {
          impId,
        });

        continue;
      }

      await removeStageMounts(staged.name);

      await zfs.destroyRecursive(staged.name);

      getImpdLogger('zfs').info('destroyed {name}, a clone or build a crash cut short', {
        name: staged.name,
      });

      removeMountDir(buildStagingDir(staged.name));
    }
  };

  const artifacts = createZfsArtifacts({
    zfs,
    run: deps.run,
    keys,
    runSerial,
    runSnapshot,
    withHeldSnapshot,
    listAll,
    setupMount,
    removeMount,
    removeMountDir,
    removeMountsUnder,
    removeDataset,
    startReclaim: reclaim.startReclaim,
    buildDiskName,
    artifactsDataset: datasets.artifacts,
    writeToDisk: deps.writeToDisk ?? writeToDiskAsync,
  });

  const sweep = createZfsSweep({
    zfs,
    dataDir: deps.dataDir,
    root: deps.root,
    datasets,
    heldSnapshots,
    sweepMounts,
    listAll,
    readMounts,
    removeDataset,
    buildDiskDir,
    buildImageDir,
    removeMountDir,
    resolveSnapshotDir: (impId) => resolveImpPaths(impId).snapshotDir,
  });

  const setupMounts = async (): Promise<void> => {
    const entries = await listAll();

    for (const disk of listChildren(entries, datasets.disks)) {
      await setupMount(disk.name, buildDiskDir(getChildId(disk.name, datasets.disks)));
    }

    for (const image of listChildren(entries, datasets.images)) {
      await setupMount(image.name, buildImageDir(getChildId(image.name, datasets.images)));
    }

    for (const artifact of listChildren(entries, datasets.artifacts)) {
      await setupMount(
        artifact.name,
        join(buildArtifactsDir(deps.dataDir), getChildId(artifact.name, datasets.artifacts)),
      );
    }
  };

  return {
    kind: 'zfs',

    start: (live) =>
      runSerial(async () => {
        await checkZfsVersions({
          zfs,
          readModuleVersion,
          isUiomoveBugAllowed: deps.isUiomoveBugAllowed,
          host,
        });

        if (parseZfsMounts(readMounts()).get(deps.dataDir) !== deps.root) {
          throw new Error(
            `zfs: ${deps.root} is not mounted on ${deps.dataDir} (host/scripts/setup-storage.sh mounts it)`,
          );
        }

        await createMissingDatasets();
        await setupMount(datasets.mem, join(deps.dataDir, 'mem'));
        await resolveStaging(live.openOperationIds);

        // the start holds the lane already
        const swept = await sweep.removeLeftovers(
          (task) => task(),
          () => Promise.resolve(live),
          { isDryRun: false, isOrphans: false },
        );

        printSweep(getImpdLogger('storage'), swept, 'each');

        await reclaim.runReclaim(reclaim.runReclaimStep);

        await setupMounts();
      }),

    dropUnnamed: async (readLive, options) => {
      const swept = await sweep.removeLeftovers(runSerial, readLive, options);

      if (!options.isDryRun) {
        reclaim.startReclaim();
      }

      return swept;
    },

    resolveImpPaths,
    ...createZfsMoves({
      zfs,
      datasets,
      runSerial,
      listAll,
      setupMount,
      removeMount,
      removeMountDir,
      buildStagingDir,
      keys,
      rootfsFile: ROOTFS_FILE,
    }),

    createImpDisk: async (impId, source) => {
      const target = buildDiskName(impId);

      if (source.kind === 'imp') {
        const snapshot = `${buildDiskName(source.impId)}@fork-${Bun.randomUUIDv7()}`;

        await runSnapshot(() =>
          withHeldSnapshot(snapshot, async () => {
            await zfs.snapshot(snapshot);

            try {
              await zfs.clone(snapshot, target);
            } finally {
              // ZFS keeps a snapshot marked for deferred destroy while its clone needs it.
              await zfs.destroyDeferred(snapshot);
            }

            await setupMount(target, buildDiskDir(impId));
          }),
        );

        return;
      }

      if (source.kind === 'empty') {
        await runSerial(async () => {
          await zfs.create(target);

          await setupMount(target, buildDiskDir(impId));
        });

        writeFileSync(join(buildDiskDir(impId), ROOTFS_FILE), '');

        return;
      }

      // A ZFS promote can move a checkpoint's snapshot to another dataset, so the lookup is serial.
      await runSerial(async () => {
        const origin = await readOrigin(source);
        const existing = await zfs.listIfPresent(target);

        if (existing.length === 0) {
          await zfs.clone(origin, target);
        } else if (!existing.some((entry) => entry.name === target && entry.origin === origin)) {
          throw new Error(`zfs: ${target} is not a clone of ${origin}`);
        }

        const directory = buildDiskDir(impId);

        await setupMount(target, directory);

        renameFetchedDisk(target, directory);
      });
    },

    removeImpDisk: async (impId, checkpoints) => {
      // a pinned checkpoint's snapshot stays unmarked, so the reclaim keeps the retired dataset
      const removed = checkpoints.filter(
        (checkpoint) =>
          !checkpoint.isPinned && parseStorageKey(checkpoint.key).kind === 'legacy-checkpoint',
      );

      await runSerial(async () => {
        const entries = await listAll();

        const names = new Set(entries.map((entry) => entry.name));

        for (const checkpoint of removed) {
          for (const snapshot of listCheckpointSnapshots(entries, checkpoint.id)) {
            if (!snapshot.deferDestroy) {
              await zfs.destroyDeferred(snapshot.name);
            }
          }
        }

        await removeMount(buildDiskDir(impId));

        if (names.has(buildRestoreName(impId))) {
          await zfs.destroy(buildRestoreName(impId));
        }

        if (names.has(buildDiskName(impId))) {
          await removeDataset(buildDiskName(impId));
        }
      });

      reclaim.startReclaim();
    },

    ...createZfsDiskStages({
      zfs,
      runSerial,
      buildDiskName,
      buildDiskDir,
      buildStagingDir,
      staging: datasets.staging,
      readOrigin: keys.readOrigin,
      setupMount,
      removeMount,
      removeStageMounts,
      removeDiskStage: async (name) => {
        const entries = await zfs.listIfPresent(name);

        await removeDiskStage(name, entries);
      },
      startReclaim: reclaim.startReclaim,
      writeToDisk: deps.writeToDisk ?? writeToDiskAsync,
      renameFetchedDisk,
      rootfsFile: ROOTFS_FILE,
    }),

    ...createZfsCheckpoints({
      runSerial,
      listAll,
      disksDataset: datasets.disks,
    }),

    ...artifacts,

    streams: createZfsStreams({
      zfs,
      streams,
      keys,
      withHeldSnapshot,
      runSerial,
      runSnapshot,
      listAll,
      setupMount,
      removeMount,
      removeMountDir,
      removeArtifact: artifacts.removeArtifact,
      buildDiskName,
      buildCheckDir: (stageKey) => join(deps.dataDir, 'staging', `check-${stageKey}`),
    }),

    ...createZfsBackups({
      zfs,
      dataDir: deps.dataDir,
      datasets,
      runSerial,
      listAll,
      readMounts,
      setupMount,
      removeMount,
      startReclaim: reclaim.startReclaim,
      keys,
    }),

    waitForReclaim: reclaim.waitForReclaim,
    stop: reclaim.waitForReclaim,

    ...createZfsUsage({
      zfs,
      root: deps.root,
      datasets,
      buildDiskName,
      resolveImpPaths,
      buildArtifactName: keys.buildArtifactName,
    }),

    readUsage: async () => {
      const usage = await zfs.readUsage(deps.root);

      return { usedBytes: usage.used, availableBytes: usage.available };
    },

    readWarnings: () => host.warnings,
  };
}

function readZfsModuleVersion(): string | null {
  try {
    return readFileSync('/sys/module/zfs/version', 'utf8').trim();
  } catch {
    return null;
  }
}

// A recursive removal would delete the files of a dataset still mounted there.
function removeMountDir(directory: string): void {
  if (existsSync(directory)) {
    rmdirSync(directory);
  }
}

const FETCHED_DISK_FILE = 'disk.ext4';

function renameFetchedDisk(target: string, directory: string): void {
  const fetched = join(directory, FETCHED_DISK_FILE);
  const disk = join(directory, ROOTFS_FILE);
  const file = lstatSync(fetched, { throwIfNoEntry: false });

  if (file !== undefined) {
    if (!file.isFile() || lstatSync(disk, { throwIfNoEntry: false }) !== undefined) {
      throw new Error(`zfs: ${target} has ambiguous disk files`);
    }

    renameSync(fetched, disk);
  }
}
