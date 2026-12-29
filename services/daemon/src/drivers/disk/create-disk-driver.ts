import { toTagged } from '@zgeoff/std';
import type { DiskOperations, WorkID } from '../../core/drivers/disk/types';
import type { FilesID, ImpID } from '../../core/tables/types';
import type { CommandRunner } from '../../platform/process/command-runner';
import { usedMemoryFile } from '../../vm/sleep/used-memory-file';
import { parseStageKey } from '../../vm/storage/artifacts/parse-stage-key';
import { toStageKey } from '../../vm/storage/artifacts/to-stage-key';
import { DISK_TIMEOUT_MS } from '../../vm/storage/constants';
import { growDiskFile } from '../../vm/storage/grow-disk-file';
import { readDiskSize } from '../../vm/storage/read-disk-size';
import { runDiskCall } from '../../vm/storage/run-disk-call';
import { runDiskMutation } from '../../vm/storage/run-disk-mutation';
import type { StorageBackend } from '../../vm/storage/storage-backend';

interface LinuxDiskDriver extends DiskOperations {
  readonly storage: StorageBackend;
}

const CAPTURE_TIMEOUT_MS = 8000;

export function createDiskDriver(
  backend: StorageBackend,
  command: CommandRunner,
  signalAfter: (timeoutMs: number) => AbortSignal = (timeoutMs) => AbortSignal.timeout(timeoutMs),
): LinuxDiskDriver {
  const read = <T>(run: () => Promise<T>) => runDiskCall(run, signalAfter(DISK_TIMEOUT_MS));
  const resolveDisk = (id: ImpID) => backend.resolveImpPaths(id).disk;
  const readDiskBytes = (id: ImpID) => readDiskSize(resolveDisk(id), signalAfter(DISK_TIMEOUT_MS));

  const createDisk: DiskOperations['createDisk'] = async (id, files) => {
    const signal = signalAfter(DISK_TIMEOUT_MS);
    const path = resolveDisk(id);

    if (backend.kind === 'xfs') {
      const existing = await readDiskSize(path, signal);

      if (existing !== null) {
        return { diskBytes: existing, needsFiles: false };
      }
    }

    await runDiskMutation(
      () => backend.createImpDisk(id, { kind: 'artifact', key: files }),
      signal,
    );

    const diskBytes = await readDiskSize(path, signal);

    if (diskBytes === null) {
      throw new Error(`missing cloned disk of ${id}`);
    }

    return { diskBytes, needsFiles: backend.kind === 'zfs' };
  };

  const capture = (id: ImpID, work: WorkID, cancelled?: AbortSignal) => {
    const deadline = signalAfter(CAPTURE_TIMEOUT_MS);
    const signal = cancelled === undefined ? deadline : AbortSignal.any([deadline, cancelled]);

    return runDiskMutation(() => backend.captureArtifactDisk(toStageKey(work), id), signal);
  };

  const commitStage: DiskOperations['commitStage'] = (work, files) =>
    runDiskMutation(
      () => backend.renameArtifact(toStageKey(work), files),
      signalAfter(DISK_TIMEOUT_MS),
    );

  const removeFiles: DiskOperations['removeFiles'] = (files) =>
    runDiskMutation(() => backend.removeArtifact(files), signalAfter(DISK_TIMEOUT_MS));

  const readRoom: DiskOperations['readRoom'] = async () => {
    const usage = await read(backend.readUsage);

    return { freeBytes: usage.availableBytes, totalBytes: usage.usedBytes + usage.availableBytes };
  };

  // Older rows name checkpoints, images and templates separately. Keep every live name at
  // startup and during cleanup, and every pin when the owner removes an imp.
  const storage: StorageBackend = {
    ...backend,
    createImpDisk: async (id, source) => {
      if (source.kind === 'artifact') {
        await createDisk(toTagged<ImpID>(id), toTagged<FilesID>(source.key));

        return;
      }

      await backend.createImpDisk(id, source);
    },
    captureArtifactDisk: (key, id, signal) => {
      const work = readCaptureWork(key);

      return work === null
        ? backend.captureArtifactDisk(key, id)
        : capture(toTagged<ImpID>(id), work, signal);
    },
    renameArtifact: (from, to) => {
      const work = readCaptureWork(from);

      return work === null
        ? backend.renameArtifact(from, to)
        : commitStage(work, toTagged<FilesID>(to));
    },
    removeArtifact: (key) => removeFiles(toTagged<FilesID>(key)),
  };

  const probeMemory = async (files: FilesID) => {
    const path = await read(() => backend.openPart(files, 'mem'));

    return usedMemoryFile.probe(path);
  };

  return {
    storage,
    resolveDisk,
    createDisk,
    stageDisk: (work, files) =>
      runDiskMutation(() => backend.stageDisk(work, files), signalAfter(DISK_TIMEOUT_MS)),
    swapDisk: (id, work, mark) =>
      runDiskMutation(() => backend.swapDisk(id, work, mark), signalAfter(DISK_TIMEOUT_MS)),
    dropStage: (work) =>
      runDiskMutation(() => backend.dropStage(work), signalAfter(DISK_TIMEOUT_MS)),
    readDiskBytes,
    growDisk: (id, bytes, purpose = 'create') =>
      growDiskFile(resolveDisk(id), { bytes, purpose }, command, signalAfter(DISK_TIMEOUT_MS)),
    captureDisk: async (id, work) => {
      await capture(id, work);
    },
    commitStage,
    removeFiles,
    markMemoryUsed: async (files) => {
      const path = await read(() => backend.openPart(files, 'mem'));

      usedMemoryFile.write(path);
    },
    clearMemoryMark: async (files) => {
      const path = await read(() => backend.openPart(files, 'mem'));

      usedMemoryFile.remove(path);
    },
    isMemoryUsed: probeMemory,
    readRoom,
  };
}

function readCaptureWork(key: string): WorkID | null {
  const stage = parseStageKey(key);

  return stage !== null && toStageKey(stage.operationId) === key
    ? toTagged<WorkID>(stage.operationId)
    : null;
}
