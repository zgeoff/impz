import invariant from 'tiny-invariant';
import { checkpointCopies } from '../../features/checkpoints/checkpoint-copies';
import type { MoveHeader } from '../../features/moves/move-header';
import type { ImpDatabase } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { applyDiskDelta } from '../../vm/storage/apply-disk-delta';
import type { Artifact, ArtifactHolder, ArtifactService } from '../../vm/storage/artifacts/types';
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

  // keeps the files of a checkpoint until the imp has it
  readonly holder: ArtifactHolder;
}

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

      const created = await deps.artifacts.createArtifact({
        kind: 'checkpoint',
        origin: { impId: request.impId },
        source: { kind: 'imp-disk', impId: workingId },
        meta: {
          diskBytes: checkpoint.diskBytes,
          ...(checkpoint.identity !== undefined && { identity: checkpoint.identity }),
        },
        createdAtMs: checkpoint.createdAt.getTime(),
        holder: request.holder,
      });

      invariant(created.kind === 'created', 'the replayed checkpoint was refused');

      const id = created.artifact.id;

      await withImpTransaction(deps.db, async (trx, atMs) => {
        await checkpointCopies.writeCopied(
          trx,
          request.impId,
          { id, label: checkpoint.label },
          atMs,
        );

        await deps.artifacts.releaseArtifact(id, { holder: request.holder }, trx);
      });
    }
  } finally {
    await removeReplayDisk(deps.storage, request.ticketId);
  }
}
