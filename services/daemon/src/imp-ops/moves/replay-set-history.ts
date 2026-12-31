import { createCheckpointArtifact } from '../../features/checkpoints/create-checkpoint-artifact';
import type { MoveHeader } from '../../features/moves/move-header';
import type { ImpDatabase } from '../../platform/db/open-database';
import { applyDiskDelta } from '../../vm/storage/apply-disk-delta';
import type { Artifact, ArtifactService } from '../../vm/storage/artifacts/types';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { toReplayDiskId } from '../../vm/storage/to-replay-disk-id';
import { removeReplayDisk } from './remove-replay-disk';

interface SetHistoryDeps {
  readonly db: ImpDatabase;
  readonly artifacts: Pick<ArtifactService, 'createArtifact' | 'releaseArtifact'>;
  readonly storage: Pick<
    StorageBackend,
    'createImpDisk' | 'removeImpDisk' | 'resolveImpPaths' | 'openPart'
  >;
}

interface SetHistoryRequest {
  readonly ticketId: string;
  readonly impId: string;
  readonly history: Artifact;

  // the header's checkpoints, oldest first; entry i is the history's layer i
  readonly checkpoints: MoveHeader['checkpoints'];
}

// A checkpoint that carried the label that artifacts keep for a sleep is replayed without one
const RESERVED_LABEL = 'sleep';

// Rebuilds the moved imp's checkpoints, oldest first, by applying each delta of the history to one
// working disk of the ticket's own and capturing it, so the checkpoints share blocks as they did
// where they came from, starting from an empty disk once the caller removed an earlier run's.
export async function replaySetHistory(
  deps: Readonly<SetHistoryDeps>,
  request: Readonly<SetHistoryRequest>,
): Promise<void> {
  const workingId = toReplayDiskId(request.ticketId);

  await deps.storage.createImpDisk(workingId, { kind: 'empty' });

  try {
    const disk = deps.storage.resolveImpPaths(workingId).disk;

    for (const [index, checkpoint] of request.checkpoints.entries()) {
      const delta = await deps.storage.openPart(request.history.storageKey, `delta-${index}`);

      await applyDiskDelta({ delta, target: disk, diskBytes: checkpoint.diskBytes });

      await createCheckpointArtifact(deps, {
        impId: request.impId,
        diskImpId: workingId,
        label: checkpoint.label === RESERVED_LABEL ? null : checkpoint.label,
        createdAt: checkpoint.createdAt,
        identity: checkpoint.identity,
        diskBytes: checkpoint.diskBytes,
      });
    }
  } finally {
    await removeReplayDisk(deps.storage, request.ticketId);
  }
}
