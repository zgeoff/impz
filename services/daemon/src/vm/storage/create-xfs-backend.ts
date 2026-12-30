import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { requireArtifactPublication } from '../../platform/build-arrival-keys';
import type { CommandRunner } from '../../platform/process/command-runner';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { runChecked } from '../../platform/process/run-checked';
import { writeToDisk } from '../../platform/process/write-file-durably';
import { RETIRED_DIRECTORY } from './artifacts/constants';
import {
  buildArtifactsDir,
  buildBackupPaths,
  buildImagePaths,
  buildImagesDir,
  buildImpPaths,
  buildImpsDir,
} from './build-imp-paths';
import { cloneIntoPlace } from './clone-into-place';
import { cloneMemoryFile } from './clone-memory-file';
import { collectArtifactLeftovers } from './collect-artifact-leftovers';
import { collectSleepStageLeftovers } from './collect-sleep-stage-leftovers';
import { countOwnerBytes } from './count-owner-bytes';
import type { OwnedFile } from './count-owner-bytes';
import { countTreeBytes } from './count-tree-bytes';
import { createReflinkClone } from './create-reflink-clone';
import { createXfsBackups } from './create-xfs-backups';
import { createXfsDiskStages } from './create-xfs-disk-stages';
import { openXfsArtifactTree } from './open-xfs-artifact-tree';
import { parseStorageKey } from './parse-storage-key';
import { printSweep } from './print-sweep';
import { listFilesUnder, probeHoldingFiles, readDirectoryOrphan } from './probe-holding-files';
import { readExtents } from './read-extents';
import { readLoopHostFreeBytes } from './read-loop-host-free-bytes';
import { readPartFileState } from './read-part-file-state';
import { readTemplateLeftovers } from './read-template-leftovers';
import { readXfsCloneAllocation } from './read-xfs-clone-allocation';
import { removeArtifactFiles } from './remove-artifact-files';
import { removeXfsStaging } from './remove-xfs-staging';
import { requireStorageKey } from './require-storage-key';
import { resolveArtifactPartPath } from './resolve-artifact-part-path';
import { resolveSleepKeyDirectory } from './resolve-sleep-key-directory';
import { resolveTemplateKeyDirectory } from './resolve-template-key-directory';
import type {
  DiskSource,
  DroppedStorage,
  LiveStorage,
  OrphanStorage,
  StorageBackend,
} from './storage-backend';

const USAGE_DEADLINE_MS = 20_000;

interface OrphanEntry {
  readonly kind: 'imp' | 'image' | 'checkpoint' | 'artifact';
  readonly id: string;
  readonly directory: string;
}

interface LeftoverPlan {
  readonly dropped: DroppedStorage[];
  readonly orphans: OrphanEntry[];
}

interface XfsBackendDeps {
  readonly dataDir: string;
  readonly now: () => number;
  readonly run: CommandRunner;
  readonly cloneFile?: (source: string, target: string) => Promise<void>;
  readonly reserveFileBytes?: number;
  readonly readFileExtents?: typeof readExtents;

  // flushes files and folders to the disk
  readonly writeToDisk?: (paths: readonly string[]) => void;
}

interface OwnedPath {
  readonly owner: string;
  readonly path: string;
}

export function createXfsBackend(deps: XfsBackendDeps): StorageBackend {
  const cloneFile =
    deps.cloneFile ?? ((source, target) => createReflinkClone(source, target, deps.run));

  const readFileExtents = deps.readFileExtents ?? readExtents;
  const flushToDisk = deps.writeToDisk ?? writeToDisk;
  const resolveImpPaths = (impId: string) => buildImpPaths(deps.dataDir, impId);

  const buildCheckpointDisk = (impId: string, checkpointId: string): string =>
    join(resolveImpPaths(impId).checkpointsDir, checkpointId, 'disk.ext4');

  // where a pinned checkpoint of a destroyed imp's folder goes
  const buildRetiredCheckpointDirectory = (impId: string, checkpointId: string): string =>
    join(buildArtifactsDir(deps.dataDir), RETIRED_DIRECTORY, impId, checkpointId);

  // A migrated key names the files where the old layout keeps them, and a new key is a folder of
  // the artifacts folder.
  const resolveKeyDirectory = (key: string): string => {
    const parsed = parseStorageKey(key);

    if (parsed.kind === 'legacy-image') {
      return buildImagePaths(deps.dataDir, parsed.digest).directory;
    }

    if (parsed.kind === 'legacy-checkpoint') {
      const kept = buildRetiredCheckpointDirectory(parsed.impId, parsed.checkpointId);
      const directory = dirname(buildCheckpointDisk(parsed.impId, parsed.checkpointId));

      return !existsSync(directory) && existsSync(kept) ? kept : directory;
    }

    if (parsed.kind === 'legacy-sleep' || parsed.kind === 'sleep-stage') {
      return resolveSleepKeyDirectory(parsed, resolveImpPaths(parsed.impId).snapshotDir);
    }

    if (parsed.kind === 'legacy-template' || parsed.kind === 'template-stage') {
      return resolveTemplateKeyDirectory(deps.dataDir, parsed);
    }

    return join(buildArtifactsDir(deps.dataDir), parsed.key);
  };

  const getSourceFile = (source: DiskSource): string => {
    if (source.kind === 'artifact') {
      return resolveArtifactPartPath(resolveKeyDirectory(source.key), 'disk');
    }

    if (source.kind === 'imp') {
      return resolveImpPaths(source.impId).disk;
    }

    throw new Error('xfs: an empty disk has no source file');
  };

  const buildArtifactDir = (key: string, stage: string | null = null): string => {
    requireArtifactPublication(stage, key);

    return join(buildArtifactsDir(deps.dataDir), requireStorageKey(key));
  };

  const openArtifactTree: StorageBackend['openArtifactTree'] = (key, base) => {
    const resolveBaseDisk =
      base === undefined ? undefined : () => getSourceFile({ kind: 'artifact', key: base });

    return openXfsArtifactTree(() => buildArtifactDir(key), resolveBaseDisk, cloneFile);
  };

  const backup = buildBackupPaths(deps.dataDir);

  const planLeftovers = (live: LiveStorage, isOrphans: boolean): LeftoverPlan => {
    const liveDigests = new Set(
      [...live.imageDigests].map((digest) =>
        basename(buildImagePaths(deps.dataDir, digest).directory),
      ),
    );

    const impIds = listEntries(buildImpsDir(deps.dataDir));

    const checkpoints = impIds
      .filter((impId) => live.impIds.has(impId))
      .flatMap((impId) => {
        const directory = resolveImpPaths(impId).checkpointsDir;

        return listEntries(directory).map((id) => ({
          kind: 'checkpoint' as const,
          id,
          directory: join(directory, id),
        }));
      })
      .filter((checkpoint) => !live.checkpointIds.has(checkpoint.id));

    const unknownImages = listEntries(buildImagesDir(deps.dataDir))
      .filter((name) => !name.startsWith('.') && !liveDigests.has(name))
      .map((name) => ({
        kind: 'image' as const,
        id: name,
        directory: join(buildImagesDir(deps.dataDir), name),
      }));

    const unknownImps = impIds
      .filter((impId) => !live.impIds.has(impId))
      .map((impId) => ({
        kind: 'imp' as const,
        id: impId,
        directory: resolveImpPaths(impId).directory,
      }));

    const artifactsDir = buildArtifactsDir(deps.dataDir);

    const leftovers = collectArtifactLeftovers(
      listEntries(artifactsDir).filter((name) => name !== RETIRED_DIRECTORY),
      live,
    );

    const toArtifact = (key: string): OrphanEntry => ({
      kind: 'artifact',
      id: key,
      directory: join(artifactsDir, key),
    });

    const unknownArtifacts = leftovers.unknown.map((key) => toArtifact(key));

    // a sleep stages in the snapshot folder of its imp, which the sweep reads for each imp it keeps
    const sleepStages = collectSleepStageLeftovers(
      new Map(
        [...live.impIds].map((impId) => [impId, listEntries(resolveImpPaths(impId).snapshotDir)]),
      ),
      live,
    ).map((key): OrphanEntry => ({
      kind: 'artifact',
      id: key,
      directory: resolveKeyDirectory(key),
    }));

    const unknownTemplates: OrphanEntry[] = readTemplateLeftovers(deps.dataDir, live);

    const unknown: OrphanEntry[] = [
      ...unknownImages,
      ...unknownTemplates,
      ...unknownImps,
      ...checkpoints,
      ...unknownArtifacts,
    ];

    const probeDropped = (entry: OrphanEntry) => isOrphans || !probeHoldingFiles(entry.directory);

    return {
      dropped: [
        ...leftovers.staging.map((key) => toStorage(toArtifact(key))),
        ...sleepStages.map((entry) => toStorage(entry)),
        ...unknown.filter((entry) => probeDropped(entry)).map((entry) => toStorage(entry)),
      ],
      orphans: unknown.filter((entry) => !probeDropped(entry)),
    };
  };

  const readOrphan = (orphan: OrphanEntry): OrphanStorage => {
    const snapshots =
      orphan.kind === 'imp' ? listEntries(resolveImpPaths(orphan.id).checkpointsDir) : [];

    return readDirectoryOrphan(orphan.kind, orphan.id, orphan.directory, snapshots);
  };

  const removeLeftover = (dropped: DroppedStorage, live: LiveStorage): void => {
    if (dropped.kind === 'image') {
      rmSync(join(buildImagesDir(deps.dataDir), dropped.id), { recursive: true, force: true });
    }

    if (dropped.kind === 'artifact') {
      // a key of the old layout names its folder where that layout keeps it
      const directory =
        parseStorageKey(dropped.id).kind === 'artifact'
          ? join(buildArtifactsDir(deps.dataDir), dropped.id)
          : resolveKeyDirectory(dropped.id);

      rmSync(directory, { recursive: true, force: true });
    }

    if (dropped.kind === 'imp') {
      rmSync(resolveImpPaths(dropped.id).directory, { recursive: true, force: true });
    }

    if (dropped.kind === 'checkpoint') {
      for (const impId of live.impIds) {
        rmSync(join(resolveImpPaths(impId).checkpointsDir, dropped.id), {
          recursive: true,
          force: true,
        });
      }
    }
  };

  const listImpFiles = (impId: string, sleepKeys: readonly string[]) => {
    const paths = resolveImpPaths(impId);

    // a sleep artifact's parts are the imp's memory; one on a legacy key lies in the snapshot folder
    const sleepParts = sleepKeys
      .filter((key) => parseStorageKey(key).kind === 'artifact')
      .flatMap((key) =>
        (['vmstate', 'mem'] as const).map((part) =>
          resolveArtifactPartPath(resolveKeyDirectory(key), part),
        ),
      );

    const checkpoints = listEntries(paths.checkpointsDir).map((id) =>
      buildCheckpointDisk(impId, id),
    );

    return [paths.disk, ...checkpoints, paths.memFile, paths.vmstate, ...sleepParts]
      .filter((path) => existsSync(path))
      .map((path) => ({ owner: `imp:${impId}`, path }));
  };

  // the backup tree's reflink copies hold blocks between runs, so the tree counts as an owner
  const listOtherFiles = (sleepKeys: ReadonlySet<string>) => {
    const images = listEntries(buildImagesDir(deps.dataDir))
      .filter((name) => !name.startsWith('.'))
      .map((name) => ({
        owner: `image:${name}`,
        path: join(buildImagesDir(deps.dataDir), name, 'rootfs.ext4'),
      }));

    const tree = listFilesUnder(backup.tree).map((path) => ({ owner: 'backup', path }));

    // an imp owns its sleep artifacts' files, and no second owner may count them
    const artifacts = listEntries(buildArtifactsDir(deps.dataDir))
      .filter((name) => !sleepKeys.has(name))
      .flatMap((name) =>
        listFilesUnder(join(buildArtifactsDir(deps.dataDir), name)).map((path) => ({
          owner: `artifact:${name}`,
          path,
        })),
      );

    return [...images, ...tree, ...artifacts].filter((file) => existsSync(file.path));
  };

  const usageState: { resumeImpId: string | null } = { resumeImpId: null };

  const setupReserveFile = async (): Promise<void> => {
    const bytes = deps.reserveFileBytes ?? 0;
    const file = join(deps.dataDir, 'reserve');

    if (bytes === 0 || existsSync(file)) {
      return;
    }

    const stats = statfsSync(deps.dataDir);

    if (stats.bavail * stats.bsize < 2 * bytes) {
      getImpdLogger('xfs').info('too little free space for the {bytes}-byte reserve file', {
        bytes: String(bytes),
      });

      return;
    }

    await runChecked(['fallocate', '-l', String(bytes), `${file}.new`], {}, deps.run);

    renameSync(`${file}.new`, file);
  };

  const removeUnnamed: StorageBackend['dropUnnamed'] = async (live, options) => {
    const plan = planLeftovers(live, options.isOrphans);
    const kept = plan.orphans.map((orphan) => readOrphan(orphan));

    // after every listing and before the first removal; nothing awaits between it and them
    await options.beforeDrop?.();

    if (!options.isDryRun) {
      for (const leftover of plan.dropped) {
        removeLeftover(leftover, live);
      }
    }

    return { dropped: plan.dropped, kept };
  };

  return {
    kind: 'xfs',
    readWarnings: () => [],
    start: async (live) => {
      const imagesDir = buildImagesDir(deps.dataDir);
      const staging = join(deps.dataDir, 'staging');

      rmSync(join(backup.tree, 'imps'), { recursive: true, force: true });
      rmSync(join(backup.tree, 'images'), { recursive: true, force: true });
      rmSync(backup.copies, { force: true });

      for (const name of listEntries(imagesDir).filter((entry) => entry.startsWith('.'))) {
        rmSync(join(imagesDir, name), { recursive: true, force: true });
      }

      // Older hosts cloned a replacement beside the live disk, then renamed it into place.
      // A leftover clone never became the live disk and has no operation to resume.
      for (const id of live.impIds) {
        rmSync(`${resolveImpPaths(id).disk}.new`, { force: true });
      }

      removeXfsStaging(staging, listEntries(staging), live.openOperationIds);

      const swept = await removeUnnamed(live, { isDryRun: false, isOrphans: false });

      printSweep(getImpdLogger('storage'), swept, 'each');

      await setupReserveFile();
    },

    dropUnnamed: removeUnnamed,
    resolveImpPaths,

    // reads the files in place, since a checkpoint's disk never changes once it is made
    openMoveSource: (checkpoints) =>
      Promise.resolve({
        checkpointPaths: checkpoints.map((checkpoint) =>
          resolveArtifactPartPath(resolveKeyDirectory(checkpoint.key), 'disk'),
        ),
        close: () => Promise.resolve(),
      }),

    openArtifactTree,
    readCloneAllocation: (_key, paths) => readXfsCloneAllocation(paths, readFileExtents, deps.now),
    writeArtifactTree: async (key, write, base) => {
      const directory = await openArtifactTree(key, base);

      await write(directory);

      return countTreeBytes(directory);
    },

    captureArtifactDisk: async (key, impId) => {
      const disk = join(buildArtifactDir(key), 'disk.ext4');

      if (!existsSync(disk)) {
        await cloneIntoPlace(resolveImpPaths(impId).disk, disk, cloneFile);
      }

      return statSync(disk).blocks * 512;
    },

    openStage: (key) =>
      new Promise((resolve) => {
        const directory = resolveKeyDirectory(key);

        mkdirSync(directory, { recursive: true });
        resolve(directory);
      }),

    renameArtifact: (from, to) =>
      new Promise((resolve) => {
        const source = resolveKeyDirectory(from);
        const target = buildArtifactDir(to, from);

        if (existsSync(source) || !existsSync(target)) {
          mkdirSync(dirname(target), { recursive: true });
          renameSync(source, target);
        }

        // The row that names the artifact follows this call, so the new folder and the one it left
        // must reach the disk first: a power loss then never leaves a row with no files. A rerun
        // after a cut flushes again, because the cut may have come before the first flush.
        flushToDisk([dirname(target), dirname(source)]);
        resolve();
      }),

    cloneMemory: (from, to) =>
      cloneMemoryFile(
        resolveArtifactPartPath(resolveKeyDirectory(from), 'mem'),
        resolveArtifactPartPath(resolveKeyDirectory(to), 'mem'),
        deps.run,
      ),

    openPart: (key, part) =>
      new Promise((resolve) => {
        resolve(resolveArtifactPartPath(resolveKeyDirectory(key), part));
      }),

    readPartState: async (key, part) => {
      try {
        return await readPartFileState(resolveKeyDirectory(key), part);
      } catch {
        return 'missing';
      }
    },

    removeArtifact: (key) =>
      new Promise((resolve) => {
        removeArtifactFiles(key, { resolveKeyDirectory, buildRetiredCheckpointDirectory });
        resolve();
      }),

    readArtifactKeys: (prefix) =>
      Promise.resolve(
        listEntries(buildArtifactsDir(deps.dataDir)).filter((name) => name.startsWith(prefix)),
      ),

    createImpDisk: async (impId, source) => {
      const disk = resolveImpPaths(impId).disk;

      mkdirSync(dirname(disk), { recursive: true });

      if (source.kind === 'empty') {
        writeFileSync(disk, '');

        return;
      }

      await cloneIntoPlace(getSourceFile(source), disk, cloneFile);
    },

    removeImpDisk: (impId, checkpoints) => {
      const paths = resolveImpPaths(impId);

      for (const checkpoint of checkpoints) {
        const parsed = parseStorageKey(checkpoint.key);
        const directory = dirname(buildCheckpointDisk(impId, checkpoint.id));

        if (parsed.kind === 'legacy-checkpoint' && checkpoint.isPinned && existsSync(directory)) {
          const kept = buildRetiredCheckpointDirectory(impId, checkpoint.id);

          mkdirSync(dirname(kept), { recursive: true });
          renameSync(directory, kept);
        }
      }

      rmSync(paths.disk, { force: true });
      rmSync(paths.checkpointsDir, { recursive: true, force: true });

      return Promise.resolve();
    },

    readDiskOrigins: () => Promise.resolve([]),

    ...createXfsDiskStages({
      dataDir: deps.dataDir,
      cloneFile,
      resolveDisk: (id) => resolveImpPaths(id).disk,
      resolveSource: (key) => getSourceFile({ kind: 'artifact', key }),
      writeToDisk: flushToDisk,
    }),

    ...createXfsBackups({
      dataDir: deps.dataDir,
      resolveKeyFile: (key) => resolveArtifactPartPath(resolveKeyDirectory(key), 'disk'),
      resolveKeyDirectory,
    }),

    stop: () => Promise.resolve(),

    measureUsage: async (imps) => {
      const deadline = deps.now() + USAGE_DEADLINE_MS;
      const owned: OwnedFile[] = [];
      const ids = imps.map((imp) => imp.impId);
      const start = Math.max(0, ids.indexOf(usageState.resumeImpId ?? ''));
      const ordered = [...ids.slice(start), ...ids.slice(0, start)];

      const readAll = async (files: readonly OwnedPath[]) => {
        for (const file of files) {
          const read = await readOwnedExtents(readFileExtents, file.path, deadline, deps.now);

          owned.push({ owner: file.owner, extents: read.extents });

          if (!read.isComplete) {
            return false;
          }
        }

        return true;
      };

      const finished: string[] = [];

      const sleepKeys = new Set(imps.flatMap((imp) => imp.sleepKeys));

      const isOthersRead = await readAll(listOtherFiles(sleepKeys));

      for (const impId of isOthersRead ? ordered : []) {
        const sleeps = imps.find((imp) => imp.impId === impId)?.sleepKeys ?? [];

        if (!(await readAll(listImpFiles(impId, sleeps)))) {
          break;
        }

        finished.push(impId);
      }

      const isPartial = finished.length < ordered.length;

      usageState.resumeImpId = isPartial ? (ordered[finished.length] ?? null) : null;

      const totals = countOwnerBytes(owned);

      const report = new Map(
        finished.map((impId) => {
          const total = totals.get(`imp:${impId}`) ?? { exclusiveBytes: 0, sharedBytes: 0 };

          return [impId, { ...total, isUpperBound: false }];
        }),
      );

      return { imps: report, isPartial };
    },

    readUsage: () => {
      const stats = statfsSync(deps.dataDir);
      const available = stats.bavail * stats.bsize;

      // a loop-mounted XFS file can grow only as far as its host directory lets it
      const hostFree = readLoopHostFreeBytes(deps.dataDir) ?? available;

      return Promise.resolve({
        usedBytes: (stats.blocks - stats.bfree) * stats.bsize,
        availableBytes: Math.min(available, hostFree),
      });
    },
  };
}

// readdir order differs between filesystems, so a sweep sorts to list the same order on each
function listEntries(directory: string): string[] {
  return existsSync(directory) ? readdirSync(directory).toSorted() : [];
}

function toStorage(entry: OrphanEntry): DroppedStorage {
  return { kind: entry.kind, id: entry.id };
}

async function readOwnedExtents(
  readFileExtents: typeof readExtents,
  path: string,
  deadline: number,
  now: () => number,
) {
  try {
    return await readFileExtents(path, deadline, now);
  } catch (error) {
    if (existsSync(path)) {
      throw error;
    }

    return { extents: [], isComplete: true };
  }
}
