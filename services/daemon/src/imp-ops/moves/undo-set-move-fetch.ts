import {
  readMayHaveAccepted,
  readMoveReceiveProgress,
} from '../../features/moves/move-receive-progress';
import type { MoveReceiveProgress } from '../../features/moves/move-receive-progress';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readMoveTicket } from '../../platform/db/read-move-ticket';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { RoomHolds } from './create-room-holds';
import { pickFetchUndo } from './pick-fetch-undo';
import { readIsCopyHeld, releaseFetchedSet } from './release-fetched-set';
import { releaseMoveRoom } from './release-move-room';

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

  const row = mayHaveAccepted ? undefined : await readMoveTicket(deps.db, ids.ticketId);

  const isCopyHeld = await readIsCopyHeld(deps.db, ids.ticketId);

  const undo = pickFetchUndo({ mayHaveAccepted, isCopyHeld, hasTicket: row !== undefined });

  if (undo.isRoomFreedFirst) {
    releaseMoveRoom(deps.holds, ids.ticketId);
  }

  if (undo.isAbortAsked && row !== undefined) {
    const progress = await readMoveReceiveProgress(deps.db, ids.operationId);

    await deps.abortAndWait(row, progress);
  }

  releaseMoveRoom(deps.holds, ids.ticketId);

  if (undo.isCopyReleased) {
    await releaseFetchedSet(deps, ids.ticketId);
  }
}
