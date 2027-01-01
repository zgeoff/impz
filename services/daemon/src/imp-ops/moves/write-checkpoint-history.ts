import { join } from 'node:path';
import { buildOperationHolder } from '../../core/files/artifacts/build-operation-holder';
import type { ArtifactService } from '../../core/files/artifacts/types';
import type { DiskBudget } from '../../core/files/disk-budget';
import type { CheckpointRecord } from '../../features/checkpoints/checkpoint-record';
import { DiskFullError } from '../../vm/storage/disk-full-error';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { toStageKey } from '../../vm/storage/to-stage-key';
import type { DeltaPart } from '../../vm/storage/types';
import { writeDiskDelta } from '../../vm/storage/write-disk-delta';
import { closeMoveSource } from './close-move-source';
import { roundToBlocks } from './round-to-blocks';
import type { SealedHistory } from './sealed-history-schema';

interface CheckpointHistoryDeps {
  readonly storage: Pick<StorageBackend, 'openMoveSource' | 'writeArtifactTree'>;
  readonly artifacts: Pick<ArtifactService, 'commitStaged' | 'waitForSeals'>;
  readonly diskBudget: Pick<DiskBudget, 'withGrowingRoom'>;
}

interface CheckpointHistoryRequest {
  readonly operationId: string;
  readonly signal: AbortSignal;
  readonly impId: string;

  // the history's ID after its `ch-` prefix
  readonly name: string;

  // oldest first, no more than a move carries
  readonly checkpoints: readonly CheckpointRecord[];
}

const ROOM_STEP_BYTES = 64 * 1024 ** 2;

// Writes the checkpoints, oldest first, each as its delta from the one before, into one held
// history artifact staged under the operation's own key, within room the disk budget grants, and
// waits for its seal. A ZFS host reads each checkpoint from a read-only clone.
export async function writeCheckpointHistory(
  deps: Readonly<CheckpointHistoryDeps>,
  request: Readonly<CheckpointHistoryRequest>,
): Promise<SealedHistory | undefined> {
  const checkpoints = request.checkpoints;

  if (checkpoints.length === 0) {
    return undefined;
  }

  const source = await deps.storage.openMoveSource(
    checkpoints.map((checkpoint) => ({ id: checkpoint.id, key: checkpoint.storageKey })),
  );

  const stageKey = toStageKey(request.operationId);
  const layerBytes: number[] = [];
  const diskBytes: number[] = [];

  try {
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
    await closeMoveSource(source, request.impId);
  }

  const parts = checkpoints.map((_, index): DeltaPart => `delta-${index}`);

  const artifact = await deps.artifacts.commitStaged({
    kind: 'checkpoint-history',
    origin: { impId: request.impId },
    operationId: request.operationId,
    name: request.name,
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
      identity: checkpoint.identity,
      diskBytes: diskBytes[index] ?? checkpoint.diskBytes,
    })),
    checkpointBytes: layerBytes.reduce((sum, bytes) => sum + roundToBlocks(bytes), 0),
  };
}
