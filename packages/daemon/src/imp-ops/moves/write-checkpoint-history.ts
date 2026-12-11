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
      const held = { bytes: 0 };
      const total = { bytes: 0 };

      // Each check of the room reads the disk's usage, so the room grows past the need by what it
      // held before, up to a step.
      const growRoom = async (maxBytes: number, writtenBytes: number): Promise<void> => {
        if (total.bytes + maxBytes > held.bytes) {
          held.bytes = total.bytes + maxBytes + Math.min(held.bytes, ROOM_STEP_BYTES);

          await grow(held.bytes, total.bytes + writtenBytes);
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
