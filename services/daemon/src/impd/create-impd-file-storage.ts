import { lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { FileStorage, StageFileRequest, StagedFile, WriteStage } from '../core/files/types';
import type { Bytes } from '../core/tables/types';
import type { CommandRunner } from '../platform/process/command-runner';
import { writeToDiskAsync } from '../platform/process/write-to-disk-async';
import { buildArtifactManifest } from '../vm/storage/artifacts/build-artifact-manifest';
import { buildPartDigests } from '../vm/storage/artifacts/build-part-digests';
import { runPartHashes } from '../vm/storage/artifacts/run-part-hashes';
import { buildSystemDrivePath } from '../vm/storage/build-imp-paths';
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
  growRoom: Parameters<WriteStage>[1],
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
  let stageDirectory: string | undefined;

  await storage.writeArtifactTree(
    request.key,
    async (directory) => {
      stageDirectory = directory;

      await write(
        {
          disk: join(directory, 'rootfs.ext4'),
          memory: request.hasMemory ? directory : null,
          systemDrive: needsDrive ? join(directory, 'system-drive') : null,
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
                    await growRoom(limits.maxBytes);

                    await streams.receive(
                      {
                        stageKey: request.key,
                        artifactId: request.id,
                        quotaBytes: limits.maxBytes,
                        diskBytes: limits.diskBytes,
                      },
                      openBody(bytes.output, close),
                    );

                    state.isReceived = true;
                  } finally {
                    close();
                  }
                },
        },
        growRoom,
      );
    },
    request.baseKey ?? undefined,
  );

  invariant(stageDirectory !== undefined, `No stage for ${request.id}`);

  const received = state.isReceived ? await openReceived?.(request.key, request.id) : undefined;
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

    const hashes = request.seals
      ? await runPartHashes(paths, new AbortController().signal, deps.run)
      : null;

    const manifest =
      hashes === null
        ? null
        : buildArtifactManifest({
            kind: request.kind,
            parentDigest: request.parentDigest,
            meta: request.meta,
            parts: hashes.map((hash, index) => {
              const part = parts[index];

              invariant(part !== undefined, 'Each hash names a part.');

              return { part, ...hash };
            }),
          });

    return {
      diskBytes: disk.size,
      sizeBytes: stats.reduce((bytes, info) => bytes + info.blocks * 512, state.sizeBytes),
      parts,
      digest: manifest?.digest ?? null,
      partDigests:
        manifest === null || hashes === null
          ? null
          : buildPartDigests(parts, hashes, manifest.configDigest),
      commit: async () => {
        if (received === undefined || streams === undefined) {
          await storage.renameArtifact(request.key, request.id);
        } else {
          await streams.commit(request.key, request.id);
          await storage.removeArtifact(request.key);
        }
      },
    };
  } finally {
    await received?.close();
  }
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
  const maxBytes = await estimate(key);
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
