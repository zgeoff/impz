import type { ImpDatabase } from '../../platform/db/open-database';
import { readSendTicket } from '../../platform/db/read-send-ticket';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { buildHistoryName } from './build-history-name';
import { readSetMoveStartProgress } from './read-set-move-start-progress';
import { removeCheckpointHistory } from './remove-checkpoint-history';

// Removes the history that a start's mark wrote unless the start's own ticket is on record.
// Another move's ticket on the imp leaves it to remove, since the history is keyed by this start.
export async function removeUnticketedHistory(
  deps: Readonly<{
    db: ImpDatabase;
    storage: Pick<StorageBackend, 'removeArtifact'>;
    artifacts: Pick<ArtifactService, 'releaseArtifact'>;
  }>,
  operationId: string,
): Promise<void> {
  const progress = await readSetMoveStartProgress(deps.db, operationId);

  const ticket =
    progress.ticketId === undefined ? undefined : await readSendTicket(deps.db, progress.ticketId);

  if (ticket === undefined) {
    await removeCheckpointHistory(deps, {
      operationId,
      name: buildHistoryName(operationId, 'mark'),
    });
  }
}
