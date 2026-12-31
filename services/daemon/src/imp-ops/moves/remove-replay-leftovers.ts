import {
  appendCheckpointEvent,
  listCheckpoints,
} from '../../features/checkpoints/checkpoint-record';
import type { ImpDatabase } from '../../platform/db/open-database';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { removeReplayDisk } from './remove-replay-disk';

interface ReplayLeftoversDeps {
  readonly db: ImpDatabase;
  readonly artifacts: Pick<ArtifactService, 'releaseArtifact'>;
  readonly storage: Pick<StorageBackend, 'removeImpDisk' | 'resolveImpPaths'>;
}

// Removes what an earlier run of a ticket's replay made: its working disk, and each checkpoint of
// the received imp. The imp is new on this host, so an earlier run made every checkpoint it holds;
// each loses its label and the imp's hold, and retention removes its files.
export async function removeReplayLeftovers(
  deps: Readonly<ReplayLeftoversDeps>,
  request: Readonly<{ ticketId: string; impId: string }>,
): Promise<void> {
  await removeReplayDisk(deps.storage, request.ticketId);

  const checkpoints = await listCheckpoints(deps.db, request.impId);

  for (const checkpoint of checkpoints) {
    await withImpTransaction(deps.db, async (trx, at) => {
      if (checkpoint.label !== null) {
        await deps.artifacts.releaseArtifact(
          checkpoint.id,
          { tag: { scope: { imp: request.impId }, name: checkpoint.label } },
          trx,
        );
      }

      await deps.artifacts.releaseArtifact(checkpoint.id, { holder: `imp:${request.impId}` }, trx);

      await appendCheckpointEvent(trx, at, 'CheckpointRemoved', checkpoint);
    });
  }
}
