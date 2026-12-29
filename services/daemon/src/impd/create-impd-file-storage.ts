import { lstat, readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { FileStorage, StageFileRequest, StagedFile, WriteStage } from '../core/files/types';
import type { Bytes } from '../core/tables/types';
import type { CommandRunner } from '../platform/process/command-runner';
import { writeToDiskAsync } from '../platform/process/write-to-disk-async';
import { toStreamBound } from '../platform/to-stream-bound';
import { buildArtifactManifest } from '../vm/storage/artifacts/build-artifact-manifest';
import { buildPartDigests } from '../vm/storage/artifacts/build-part-digests';
import { runPartHashes } from '../vm/storage/artifacts/run-part-hashes';
import { buildSystemDrivePath } from '../vm/storage/build-imp-paths';
import { isDiskFullError } from '../vm/storage/disk-full-error';
import { parseStorageKey } from '../vm/storage/parse-storage-key';
import type { ArtifactStreams, StorageBackend } from '../vm/storage/storage-backend';
import { deriveFileSha256 } from '../vm/storage/system-file-info';
import { openSavedFilePaths } from './open-saved-file-paths';

interface FileStorageDeps {
  readonly dataDir: string;
  readonly storage: StorageBackend;
  readonly run: CommandRunner;
}

export function createImpdFileStorage(deps: Readonly<FileStorageDeps>): FileStorage {
  const storage = deps.storage;
  const streams = storage.streams;
  const estimate = streams?.estimateArtifact;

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
    streams:
      streams === undefined || estimate === undefined
        ? null
        : {
            form: 'zfs',
            open: (key, close) => openStream(streams, estimate, key, close),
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
  const state = { isReceived: false, sizeBytes: 0 };
  const streams = storage.streams;
  const openReceived = streams?.openReceived;

  const systemDrive =
    request.systemDriveDigest === null
      ? null
      : buildSystemDrivePath(deps.dataDir, request.systemDriveDigest);

  const hasDrive = systemDrive === null ? true : await Bun.file(systemDrive).exists();
  const needsDrive = !hasDrive;
  const parts = request.hasMemory ? (['disk', 'mem', 'vmstate'] as const) : (['disk'] as const);

  const stageDirectory = await storage.openArtifactTree(request.key, request.baseKey ?? undefined);

  const diskPath = join(stageDirectory, 'rootfs.ext4');
  const stageParts = [...parts, ...(needsDrive ? ['system-drive'] : [])];

  if (request.baseKey !== null) {
    await trimClonedTree(stageDirectory, request.hasMemory, needsDrive);
  }

  const stagePaths = stageParts.map((part) => {
    const name = part === 'disk' ? 'rootfs.ext4' : part;

    return join(stageDirectory, name);
  });

  const readCloneAllocation = storage.readCloneAllocation;

  const baselineCloneBytes =
    request.baseKey === null || readCloneAllocation === undefined
      ? null
      : await readCloneAllocation(request.key, stagePaths);

  const baselineBytes = await readAllocatedBytes(stagePaths);

  const readCloneWrittenBytes = async () => {
    const cloneBytes =
      baselineCloneBytes === null ? null : await readCloneAllocation?.(request.key, stagePaths);

    return cloneBytes === null || cloneBytes === undefined || baselineCloneBytes === null
      ? null
      : Math.max(0, cloneBytes - baselineCloneBytes);
  };

  const grow = async (bytes: number) => {
    const cloneWrittenBytes = await readCloneWrittenBytes();

    const writtenBytes =
      cloneWrittenBytes ?? Math.max(0, (await readAllocatedBytes(stagePaths)) - baselineBytes);

    try {
      await growRoom(bytes, writtenBytes);
    } catch (error) {
      if (cloneWrittenBytes === null || !isDiskFullError(error)) {
        throw error;
      }

      // ZFS can commit the clone's writes between reading its allocation and checking pool space.
      const latest = await readCloneWrittenBytes();

      if (latest === null || latest <= cloneWrittenBytes) {
        throw error;
      }

      await growRoom(bytes, latest);
    }
  };

  await write(
    {
      disk: diskPath,
      memory: request.hasMemory ? stageDirectory : null,
      systemDrive: needsDrive ? join(stageDirectory, 'system-drive') : null,
      receive:
        streams === undefined ||
        openReceived === undefined ||
        request.hasMemory ||
        request.baseKey !== null
          ? null
          : async (bytes, limits) => {
              invariant(!state.isReceived, 'A saved disk already has a stream.');

              let closed = false;

              const close = (): void => {
                if (!closed) {
                  closed = true;

                  bytes.close();
                }
              };

              try {
                await grow(limits.maxBytes);

                await streams.receive(
                  {
                    stageKey: request.key,
                    artifactId: request.finalKey,
                    quotaBytes: limits.maxBytes,
                    diskBytes: limits.diskBytes,
                    ...(limits.signal === undefined ? {} : { signal: limits.signal }),
                  },
                  openBody(bytes.output, close),
                );

                state.isReceived = true;
              } finally {
                close();
              }
            },
    },
    grow,
  );

  const received = state.isReceived
    ? await openReceived?.(request.key, request.finalKey)
    : undefined;

  const directory = received?.directory ?? stageDirectory;

  const paths = parts.map((part) => {
    const name = part === 'disk' ? 'rootfs.ext4' : part;

    return join(directory, name);
  });

  const storedDrive = needsDrive ? join(directory, 'system-drive') : null;

  try {
    const stats = await Promise.all(paths.map((path) => readRegularFile(path)));

    const [disk] = stats;

    invariant(disk !== undefined, `No disk for ${request.id}`);

    if (storedDrive !== null) {
      const drive = await readRegularFile(storedDrive);

      if ((await deriveFileSha256(storedDrive)) !== request.systemDriveDigest) {
        throw new Error(`The system drive of ${request.id} has a different digest.`);
      }

      state.sizeBytes += drive.blocks * 512;
    }

    await writeToDiskAsync([...paths, ...(storedDrive === null ? [] : [storedDrive]), directory]);

    const sealed = request.seals
      ? await sealStageParts(request, { parts, paths }, new AbortController().signal, deps.run)
      : null;

    return {
      diskBytes: disk.size,
      sizeBytes: stats.reduce((bytes, info) => bytes + info.blocks * 512, state.sizeBytes),
      parts,
      digest: sealed?.digest ?? null,
      partDigests: sealed?.partDigests ?? null,
      commit: async () => {
        if (received === undefined || streams === undefined) {
          await storage.renameArtifact(request.key, request.finalKey);
        } else {
          await streams.commit(request.key, request.finalKey);
          await storage.removeArtifact(request.key);
        }
      },
    };
  } finally {
    await received?.close();
  }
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

function openBody(output: Bytes['output'], close: Bytes['close']): ReadableStream<Uint8Array> {
  const iterator = output[Symbol.asyncIterator]();
  let cancelled = false;

  return new ReadableStream({
    pull: async (controller) => {
      const next = await iterator.next();

      if (cancelled) {
        return;
      }

      if (next.done === true) {
        controller.close();
      } else {
        controller.enqueue(next.value);
      }
    },
    cancel: () => {
      cancelled = true;

      close();
    },
  });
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
  request: Readonly<Pick<StageFileRequest, 'kind' | 'parentDigest' | 'meta'>>,
  files: Readonly<StageParts>,
  signal: AbortSignal,
  run: CommandRunner,
) {
  const hashes = await runPartHashes(files.paths, signal, run);

  const manifest = buildArtifactManifest({
    kind: request.kind,
    parentDigest: request.parentDigest,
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

async function openStream(
  streams: Pick<ArtifactStreams, 'openSend'>,
  estimate: (key: string) => Promise<number>,
  key: string,
  close: () => Promise<void>,
): Promise<{ readonly maxBytes: number; readonly body: Bytes }> {
  const estimateBytes = await estimate(key);

  const maxBytes = toStreamBound(estimateBytes);

  const sent = await streams.openSend(key);

  let closing: Promise<void> | undefined;

  const closeStream = async (): Promise<void> => {
    try {
      await sent.stop();
    } finally {
      await close();
    }
  };

  const stop = (): Promise<void> => (closing ??= closeStream());

  ignoreRejection(sent.done, 'the stream reader reports the command failure');

  return {
    maxBytes,
    body: {
      output: {
        async *[Symbol.asyncIterator]() {
          let bytes = 0;

          try {
            for await (const chunk of sent.stdout) {
              bytes += chunk.byteLength;

              if (bytes > maxBytes) {
                throw new Error(`The stream of ${key} exceeded its estimated length.`);
              }

              yield chunk;
            }

            await sent.done;
          } finally {
            await stop();
          }
        },
      },
      close: () => {
        ignoreRejection(stop(), 'the stream consumer does not await close');
      },
    },
  };
}
