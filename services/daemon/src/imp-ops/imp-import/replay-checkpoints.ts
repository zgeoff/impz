import type { CheckpointRecord } from '../../platform/db/checkpoint-record';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { createCheckpointArtifact } from '../checkpoints/create-checkpoint-artifact';

export interface CheckpointReplayDeps {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'createImpDisk' | 'resolveImpPaths'>;
  readonly artifacts: Pick<ArtifactService, 'createArtifact'>;
}

interface ReplayedCheckpoint {
  readonly label: string | null;
  readonly createdAt: Date;
  readonly diskBytes: number;
  readonly identity?: CheckpointRecord['identity'];
}

interface ReplayCheckpointsOptions<T extends ReplayedCheckpoint> {
  readonly impId: string;
  readonly checkpoints: readonly T[];
  readonly writeCheckpoint: (checkpoint: T, index: number, disk: string) => Promise<void>;
}

// The label that artifacts keep for a sleep is not free to a checkpoint now, and a checkpoint that
// carried it before is replayed without a label.
const RESERVED_LABEL = 'sleep';

// Each checkpoint goes over the one empty disk in turn, oldest first, so the checkpoints share every
// block they shared where they came from. The caller writes the last disk over the path it returns.
export async function replayCheckpoints<T extends ReplayedCheckpoint>(
  deps: CheckpointReplayDeps,
  options: ReplayCheckpointsOptions<T>,
): Promise<string> {
  const impId = options.impId;

  await deps.storage.createImpDisk(impId, { kind: 'empty' });

  const disk = deps.storage.resolveImpPaths(impId).disk;

  for (const [index, checkpoint] of options.checkpoints.entries()) {
    await options.writeCheckpoint(checkpoint, index, disk);

    await createCheckpointArtifact(deps, {
      impId,
      label: checkpoint.label === RESERVED_LABEL ? null : checkpoint.label,
      createdAt: checkpoint.createdAt,
      identity: checkpoint.identity,
      diskBytes: checkpoint.diskBytes,
    });
  }

  return disk;
}
