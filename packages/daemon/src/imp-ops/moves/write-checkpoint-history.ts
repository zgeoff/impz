import { join } from 'node:path';
import { MAX_MOVED_CHECKPOINTS } from '@impz/api';
import invariant from 'tiny-invariant';
import { listCheckpoints } from '../../platform/db/checkpoint-record';
import type { ImpDatabase } from '../../platform/db/open-database';
import { ImpdError } from '../../platform/errors/impd-error';
import { buildOperationHolder } from '../../vm/storage/artifacts/build-operation-holder';
import { toStageKey } from '../../vm/storage/artifacts/to-stage-key';
import type { ArtifactService, DeltaPart } from '../../vm/storage/artifacts/types';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import { DiskFullError } from '../../vm/storage/disk-full-error';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { writeDiskDelta } from '../../vm/storage/write-disk-delta';
import { roundToBlocks } from './round-to-blocks';
import type { SealedHistory } from './sealed-history-schema';

interface CheckpointHistoryDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'openMoveSource' | 'writeArtifactTree'>;
  readonly artifacts: Pick<ArtifactService, 'commitStaged' | 'waitForSeals'>;
  readonly diskBudget: Pick<DiskBudget, 'withGrowingRoom'>;
}

const ROOM_STEP_BYTES = 64 * 1024 ** 2;

// Writes the imp's checkpoints, oldest first, each as its delta from the one before, into one held
// history artifact staged under the operation's own key, within room the disk budget grants, and
// waits for its seal. A ZFS host reads each checkpoint from a read-only clone.
export async function writeCheckpointHistory(
  deps: Readonly<CheckpointHistoryDeps>,
  request: Readonly<{ operationId: string; signal: AbortSignal; params: { impId: string } }>,
): Promise<SealedHistory | undefined> {
  const listed = await listCheckpoints(deps.db, request.params.impId);

  const checkpoints = listed.toReversed();

  if (checkpoints.length === 0) {
    return undefined;
  }

  if (checkpoints.length > MAX_MOVED_CHECKPOINTS) {
    throw new ImpdError('PRECONDITION_FAILED', {
      message: `the imp has ${String(checkpoints.length)} checkpoints, and a move carries at most ${String(MAX_MOVED_CHECKPOINTS)}: delete some first`,
    });
  }

  const source = await deps.storage.openMoveSource(
    request.params.impId,
    checkpoints.map((checkpoint) => ({ id: checkpoint.id, key: checkpoint.storageKey })),
    'files',
  );

  const stageKey = toStageKey(request.operationId);
  const layerBytes: number[] = [];
  const diskBytes: number[] = [];

  try {
    invariant(source.kind === 'files', 'a move source opened for files is files');

    const paths = source.checkpointPaths;

    await deps.diskBudget.withGrowingRoom((grow) => {
      const total = { bytes: 0 };
      const granted = { bytes: 0 };

      // Each ask reads the disk's usage, a `zfs list` on ZFS, so the room grows a step at a time,
      // and by the records alone when the disk has no room for a step.
      const growRoom = async (recordBytes: number, writtenBytes: number): Promise<void> => {
        const historyBytes = total.bytes + writtenBytes;
        const neededBytes = historyBytes + recordBytes;

        if (neededBytes <= granted.bytes) {
          return;
        }

        try {
          await grow(historyBytes + Math.max(recordBytes, ROOM_STEP_BYTES), historyBytes);

          granted.bytes = historyBytes + Math.max(recordBytes, ROOM_STEP_BYTES);
        } catch (error) {
          if (!(error instanceof DiskFullError)) {
            throw error;
          }

          await grow(neededBytes, historyBytes);

          granted.bytes = neededBytes;
        }
      };

      return deps.storage.writeArtifactTree(stageKey, async (directory) => {
        for (const [index, path] of paths.entries()) {
          const base = index === 0 ? null : (paths[index - 1] ?? null);
          const part: DeltaPart = `delta-${index}`;

          const written = await writeDiskDelta(base, path, join(directory, part), growRoom);

          total.bytes += written.deltaBytes;

          layerBytes.push(written.deltaBytes);
          diskBytes.push(written.diskBytes);
        }
      });
    });
  } finally {
    await source.close();
  }

  const parts = checkpoints.map((_, index): DeltaPart => `delta-${index}`);

  const artifact = await deps.artifacts.commitStaged({
    kind: 'checkpoint-history',
    origin: { impId: request.params.impId },
    operationId: request.operationId,
    stageKey,
    parts,
    meta: null,
    holder: buildOperationHolder(request.operationId),
  });

  await deps.artifacts.waitForSeals([artifact.id], request.signal);

  return {
    artifactId: artifact.id,
    checkpoints: checkpoints.map((checkpoint, index) => ({
      label: checkpoint.label,
      createdAtMs: checkpoint.createdAt.getTime(),
      diskBytes: diskBytes[index] ?? checkpoint.diskBytes,
    })),
    checkpointBytes: layerBytes.reduce((sum, bytes) => sum + roundToBlocks(bytes), 0),
  };
}
