import type { OperationRunner } from '@impz/durable';
import type { MoveFileHolds } from '../../features/moves/move-file-holds';
import { ARTIFACT_FETCH_KIND } from '../../features/moves/sets/constants';
import { settleMoveOperations } from '../../features/moves/settle-move-operations';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readMoveTicket } from '../../platform/db/read-move-ticket';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { RoomHolds } from './create-room-holds';
import { readMayHaveAccepted, readMoveReceiveProgress } from './move-receive-progress';
import type { MoveReceiveProgress } from './move-receive-progress';
import { pickFetchUndo } from './pick-fetch-undo';
import { releaseMoveRoom } from './release-move-room';

export async function undoSetMoveFetch(
  deps: Readonly<{
    db: ImpDatabase;
    fileHolds: MoveFileHolds;
    findRunner: () => OperationRunner<ImpTransaction>;
    holds: RoomHolds;
    abortAndWait: (row: MoveTicketRow, progress: MoveReceiveProgress) => Promise<void>;
  }>,
  ids: Readonly<{ operationId: string; ticketId: string }>,
): Promise<void> {
  const mayHaveAccepted = await readMayHaveAccepted(deps.db, ids.operationId);

  const holder = deps.fileHolds.buildHolder('move-receive', ids.ticketId);

  if (!mayHaveAccepted) {
    await settleMoveOperations(deps, holder, [ARTIFACT_FETCH_KIND], { cancels: true });
  }

  const row = mayHaveAccepted ? undefined : await readMoveTicket(deps.db, ids.ticketId);

  // Keep the room if reading its holds failed.
  const isCopyHeld = await deps.fileHolds.readIsHeld(holder).catch(() => true);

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
    await deps.fileHolds.dropFiles(holder);
  }
}
