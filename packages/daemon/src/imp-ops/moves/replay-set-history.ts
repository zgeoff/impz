import { rmSync } from 'node:fs';
import { appendCheckpointEvent, listCheckpoints } from '../../platform/db/checkpoint-record';
import type { ImpDatabase } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { applyDiskDelta } from '../../vm/storage/apply-disk-delta';
import type { Artifact, ArtifactService } from '../../vm/storage/artifacts/types';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { toReplayDiskId } from '../../vm/storage/to-replay-disk-id';
import { createCheckpointArtifact } from '../checkpoints/create-checkpoint-artifact';
import type { MoveHeader } from './move-header';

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
// where they came from. A rerun drops what an earlier run made and starts again from an empty disk.
export async function replaySetHistory(
  deps: Readonly<SetHistoryDeps>,
  request: Readonly<SetHistoryRequest>,
): Promise<void> {
  await removeReceivedCheckpoints(deps, request.impId);

  const workingId = toReplayDiskId(request.ticketId);

  await removeWorkingDisk(deps, workingId);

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
        diskBytes: checkpoint.diskBytes,
      });
    }
  } finally {
    await removeWorkingDisk(deps, workingId);
  }
}

// The received imp is new on this host, so every checkpoint it holds is one an earlier run of its
// replay made: each loses its label and the imp's hold, and retention removes its files.
async function removeReceivedCheckpoints(
  deps: Readonly<SetHistoryDeps>,
  impId: string,
): Promise<void> {
  const checkpoints = await listCheckpoints(deps.db, impId);

  for (const checkpoint of checkpoints) {
    await withImpTransaction(deps.db, async (trx, at) => {
      if (checkpoint.label !== null) {
        await deps.artifacts.releaseArtifact(
          checkpoint.id,
          { tag: { scope: { imp: impId }, name: checkpoint.label } },
          trx,
        );
      }

      await deps.artifacts.releaseArtifact(checkpoint.id, { holder: `imp:${impId}` }, trx);

      await appendCheckpointEvent(trx, at, 'CheckpointRemoved', checkpoint);
    });
  }
}

async function removeWorkingDisk(deps: Readonly<SetHistoryDeps>, workingId: string): Promise<void> {
  await deps.storage.removeImpDisk(workingId, []);

  rmSync(deps.storage.resolveImpPaths(workingId).directory, { recursive: true, force: true });
}
