import { existsSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getErrorMessage } from '@impz/shared';
import type { ImpPaths } from './build-imp-paths';
import type { DiskSwap, StorageBackend, StorageKey } from './storage-backend';

interface XfsDiskStageDeps {
  readonly cloneFile: (source: string, target: string) => Promise<void>;
  readonly resolveImpPaths: (impId: string) => ImpPaths;
  readonly resolveKeyFile: (key: StorageKey) => string;

  // flushes files and folders to the disk
  readonly flushToDisk: (paths: readonly string[]) => void;
}

export function createXfsDiskStages(
  deps: Readonly<XfsDiskStageDeps>,
): Pick<StorageBackend, 'writeDiskStage' | 'removeDiskStage' | 'commitDiskStage'> {
  const buildStagePath = (impId: string, operationId: string): string =>
    join(dirname(deps.resolveImpPaths(impId).disk), `restore-${operationId}.ext4`);

  const removeStage = (impId: string, operationId: string): void => {
    const staged = buildStagePath(impId, operationId);

    rmSync(`${staged}.part`, { force: true });
    rmSync(staged, { force: true });
  };

  return {
    writeDiskStage: async (impId, operationId, key) => {
      const staged = buildStagePath(impId, operationId);
      const part = `${staged}.part`;

      removeStage(impId, operationId);

      await deps.cloneFile(deps.resolveKeyFile(key), part);

      // the copy reaches the disk before the name that says it is whole
      deps.flushToDisk([part]);

      renameSync(part, staged);

      deps.flushToDisk([dirname(staged)]);
    },

    removeDiskStage: (impId, operationId) =>
      new Promise((resolve) => {
        removeStage(impId, operationId);
        resolve();
      }),

    commitDiskStage: (impId, operationId) =>
      new Promise((resolve) => {
        const disk = deps.resolveImpPaths(impId).disk;
        const staged = buildStagePath(impId, operationId);

        resolve(runSwap(disk, staged, deps.flushToDisk));
      }),
  };
}

function runSwap(
  disk: string,
  staged: string,
  flushToDisk: (paths: readonly string[]) => void,
): DiskSwap {
  if (existsSync(staged)) {
    try {
      renameSync(staged, disk);
    } catch (error) {
      const why = getErrorMessage(error);

      return { kind: existsSync(staged) && existsSync(disk) ? 'unchanged' : 'unsettled', why };
    }
  }

  // the stage goes only by the rename or an undo, and nothing undoes a swap that has started
  if (!existsSync(disk)) {
    return { kind: 'unsettled', why: `${disk} and its stage are both gone` };
  }

  flushToDisk([dirname(disk)]);

  return { kind: 'swapped', diskBytes: statSync(disk).size };
}
