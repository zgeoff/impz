import { lstat, readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import invariant from 'tiny-invariant';
import { buildArtifactManifest } from '../core/files/artifacts/build-artifact-manifest';
import { buildPartDigests } from '../core/files/artifacts/build-part-digests';
import { runPartHashes } from '../core/files/artifacts/run-part-hashes';
import type { FileStorage, StageFileRequest, StagedFile, WriteStage } from '../core/files/types';
import type { CommandRunner } from '../platform/process/command-runner';
import { writeToDiskAsync } from '../platform/process/write-to-disk-async';
import { buildSystemDrivePath } from '../vm/storage/build-imp-paths';
import { countTreeBytes } from '../vm/storage/count-tree-bytes';
import { parseStorageKey } from '../vm/storage/parse-storage-key';
import type { StorageBackend } from '../vm/storage/storage-backend';
import { deriveFileSha256 } from '../vm/storage/system-file-info';
import { createStageRoomGrower } from './create-stage-room-grower';
import { openSavedFilePaths } from './open-saved-file-paths';

interface FileStorageDeps {
  readonly dataDir: string;
  readonly storage: StorageBackend;
  readonly run: CommandRunner;
}

export function createImpdFileStorage(deps: Readonly<FileStorageDeps>): FileStorage {
  const storage = deps.storage;

  const openDisk = async (key: string) => {
    if (parseStorageKey(key).kind === 'legacy-checkpoint') {
      const disk = await storage.openMoveSource([{ id: key, key }]);

      const [path] = disk.checkpointPaths;

      invariant(path !== undefined, `No path for ${key}`);

      return { path, close: disk.close };
    }

    return { path: await storage.openPart(key, 'disk'), close: () => Promise.resolve() };
  };

  return {
    stage: (request, write, growRoom) => writeStage(deps, request, write, growRoom),
    remove: storage.removeArtifact,
    probeKey: async (key) => {
      const keys = await storage.readArtifactKeys(key);

      return keys.includes(key);
    },
    readDiskBytes: async (key) => {
      if ((await storage.readPartState(key, 'disk')) !== 'present') {
        return null;
      }

      try {
        const disk = await openDisk(key);

        try {
          const info = await readRegularFile(disk.path);

          return info.size;
        } finally {
          await disk.close();
        }
      } catch (error) {
        const state = await storage.readPartState(key, 'disk');

        if (state === 'present') {
          throw error;
        }

        return null;
      }
    },
    prove: async (request, signal) => {
      const disk = await openDisk(request.key);

      try {
        const parts = request.hasMemory
          ? (['disk', 'mem', 'vmstate'] as const)
          : (['disk'] as const);

        const paths = parts.map((part) =>
          part === 'disk' ? disk.path : join(dirname(disk.path), part),
        );

        const sealed = await sealStageParts(request, { parts, paths }, signal, deps.run);

        return sealed.digest;
      } finally {
        await disk.close();
      }
    },
    open: async (files, folder) => {
      const disk = await openDisk(files.key);

      try {
        const directory = dirname(disk.path);

        const systemDrive = await readSystemDrive(deps.dataDir, directory, files.systemDriveDigest);

        const opened = await openSavedFilePaths(
          {
            disk: disk.path,
            memory: files.hasMemory ? directory : null,
            systemDrive,
          },
          files.key,
          folder,
          deps,
        );

        return {
          paths: opened.paths,
          close: async () => {
            await opened.close();
            await disk.close();
          },
        };
      } catch (error) {
        await disk.close();

        throw error;
      }
    },
  };
}

async function writeStage(
  deps: Readonly<FileStorageDeps>,
  request: Readonly<StageFileRequest>,
  write: WriteStage,
  growRoom: Parameters<FileStorage['stage']>[2],
): Promise<StagedFile> {
  const storage = deps.storage;

  const systemDrive =
    request.systemDriveDigest === null
      ? null
      : buildSystemDrivePath(deps.dataDir, request.systemDriveDigest);

  const hasDrive = systemDrive === null ? true : await Bun.file(systemDrive).exists();
  const needsDrive = !hasDrive;
  const parts = request.hasMemory ? (['disk', 'mem', 'vmstate'] as const) : (['disk'] as const);

  const stageDirectory = await storage.openArtifactTree(request.key, request.baseKey ?? undefined);

  const diskPath = join(stageDirectory, 'rootfs.ext4');
  const drivePath = needsDrive ? join(stageDirectory, 'system-drive') : null;

  if (request.baseKey !== null) {
    await trimClonedTree(stageDirectory, request.hasMemory, needsDrive);
  }

  const paths = parts.map((part) => (part === 'disk' ? diskPath : join(stageDirectory, part)));
  const stagePaths = [...paths, ...(drivePath === null ? [] : [drivePath])];
  const readCloneAllocation = storage.readCloneAllocation;

  const baselineCloneBytes =
    request.baseKey === null || readCloneAllocation === undefined
      ? null
      : await readCloneAllocation(request.key, stagePaths);

  const baselineBytes = await readAllocatedBytes(stagePaths);

  const grow = createStageRoomGrower({
    roomBytes: request.roomBytes,
    growRoom,
    readWrittenBytes: async () =>
      Math.max(0, (await readAllocatedBytes(stagePaths)) - baselineBytes),
    readCloneWrittenBytes:
      baselineCloneBytes === null || readCloneAllocation === undefined
        ? null
        : async () => {
            const allocated = await readCloneAllocation(request.key, stagePaths);

            const addedBytes = allocated === null ? null : allocated - baselineCloneBytes;

            return addedBytes === null || !Number.isSafeInteger(addedBytes)
              ? null
              : Math.max(0, addedBytes);
          },
  });

  await write(
    {
      disk: diskPath,
      memory: request.hasMemory ? stageDirectory : null,
      systemDrive: drivePath,
    },
    grow,
  );

  const stats = await Promise.all(paths.map((path) => readRegularFile(path)));

  const [disk] = stats;

  invariant(disk !== undefined, `No disk for ${request.id}`);

  let driveBytes = 0;

  if (drivePath !== null) {
    const drive = await readRegularFile(drivePath);

    if ((await deriveFileSha256(drivePath)) !== request.systemDriveDigest) {
      throw new Error(`The system drive of ${request.id} has a different digest.`);
    }

    driveBytes = drive.blocks * 512;
  }

  await writeToDiskAsync([...stagePaths, stageDirectory]);

  const sealed = request.seals
    ? await sealStageParts(request, { parts, paths }, new AbortController().signal, deps.run)
    : null;

  const hasImageConfig =
    request.kind === 'image' ? await Bun.file(join(stageDirectory, 'config.json')).exists() : false;

  return {
    diskBytes: disk.size,
    sizeBytes: hasImageConfig
      ? await countTreeBytes(stageDirectory)
      : stats.reduce((bytes, info) => bytes + info.blocks * 512, driveBytes),
    parts,
    digest: sealed?.digest ?? null,
    partDigests: sealed?.partDigests ?? null,
    commit: () => storage.renameArtifact(request.key, request.finalKey),
  };
}

async function trimClonedTree(
  directory: string,
  hasMemory: boolean,
  needsDrive: boolean,
): Promise<void> {
  const entries = hasMemory ? ['system-drive'] : await readdir(directory);

  for (const entry of entries) {
    if (
      entry === 'rootfs.ext4' ||
      entry === 'config.json' ||
      (entry === 'system-drive' && needsDrive)
    ) {
      continue;
    }

    await rm(join(directory, entry), { force: true, recursive: true });
  }
}

async function readAllocatedBytes(paths: readonly string[]): Promise<number> {
  let bytes = 0;

  for (const path of paths) {
    try {
      const info = await lstat(path);

      bytes += info.blocks * 512;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        throw error;
      }
    }
  }

  return bytes;
}

async function readRegularFile(path: string) {
  const info = await lstat(path);

  if (!info.isFile()) {
    throw new Error(`${path} is not a regular file.`);
  }

  return info;
}

interface StageParts {
  readonly parts: StagedFile['parts'];
  readonly paths: readonly string[];
}

async function sealStageParts(
  request: Readonly<Pick<StageFileRequest, 'kind' | 'meta'>>,
  files: Readonly<StageParts>,
  signal: AbortSignal,
  run: CommandRunner,
) {
  const hashes = await runPartHashes(files.paths, signal, run);

  const manifest = buildArtifactManifest({
    kind: request.kind,
    parentDigest: null,
    meta: request.meta,
    parts: hashes.map((hash, index) => {
      const part = files.parts[index];

      invariant(part !== undefined, 'Each hash names a part.');

      return { part, ...hash };
    }),
  });

  return {
    digest: manifest.digest,
    partDigests: buildPartDigests(files.parts, hashes, manifest.configDigest),
  };
}

async function readSystemDrive(dataDir: string, directory: string, digest: string | null) {
  if (digest === null) {
    return null;
  }

  const local = buildSystemDrivePath(dataDir, digest);

  const exists = await Bun.file(local).exists();

  return exists ? local : join(directory, 'system-drive');
}
