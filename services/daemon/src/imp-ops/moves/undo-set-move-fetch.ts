import type { ImpDatabase } from '../../platform/db/open-database';
import { readMoveTicket } from '../../platform/db/read-move-ticket';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { RoomHolds } from './create-room-holds';
import { readMayHaveAccepted, readMoveReceiveProgress } from './move-receive-progress';
import type { MoveReceiveProgress } from './move-receive-progress';
import { readIsCopyHeld, releaseFetchedSet } from './release-fetched-set';
import { releaseMoveRoom } from './release-move-room';

// Undoes the fetch of a move's receive. Before the `accept`, it asks the sender to abort and waits
// for the answer. A held copy and its room stay through that wait; with no copy, the room goes
// first, as the wait never ends for a sender that stays down.
export async function undoSetMoveFetch(
  deps: Readonly<{
    db: ImpDatabase;
    artifacts: Pick<ArtifactService, 'releaseArtifact'>;
    holds: RoomHolds;
    abortAndWait: (row: MoveTicketRow, progress: MoveReceiveProgress) => Promise<void>;
  }>,
  ids: Readonly<{ operationId: string; ticketId: string }>,
): Promise<void> {
  const mayHaveAccepted = await readMayHaveAccepted(deps.db, ids.operationId);

  if (!mayHaveAccepted) {
    const row = await readMoveTicket(deps.db, ids.ticketId);

    if (!(await readIsCopyHeld(deps.db, ids.ticketId))) {
      releaseMoveRoom(deps.holds, ids.ticketId);
    }

    if (row !== undefined) {
      const progress = await readMoveReceiveProgress(deps.db, ids.operationId);

      await deps.abortAndWait(row, progress);
    }
  }

  releaseMoveRoom(deps.holds, ids.ticketId);

  if (!mayHaveAccepted) {
    await releaseFetchedSet(deps, ids.ticketId);
  }
}
