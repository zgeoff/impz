import type { OperationRunner } from '@impz/durable';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readSendTicket } from '../../platform/db/read-send-ticket';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { ARTIFACT_CREATE_KIND } from '../../vm/storage/artifacts/constants';
import type { MoveFileHolds } from './move-file-holds';
import { removeUnusedMoveSetHolds } from './remove-unused-move-set-holds';
import { ARTIFACT_PUBLISH_KIND } from './sets/constants';
import { settleMoveOperations } from './settle-move-operations';

interface UndoDeps {
  readonly db: ImpDatabase;
  readonly findRunner: () => OperationRunner<ImpTransaction>;
  readonly fileHolds: Pick<MoveFileHolds, 'buildHolder' | 'dropUnlistedFiles'>;
}

// Drops the set and the holds of a start that recorded no send ticket. A recorded ticket owns them.
export async function undoUnrecordedMoveSet(
  deps: Readonly<UndoDeps>,
  ticketId: string | undefined,
): Promise<void> {
  if (ticketId === undefined) {
    return;
  }

  const ticket = await readSendTicket(deps.db, ticketId);

  if (ticket?.done_at === null) {
    return;
  }

  await settleMoveOperations(deps, deps.fileHolds.buildHolder('move', ticketId), [
    ARTIFACT_CREATE_KIND,
    ARTIFACT_PUBLISH_KIND,
  ]);

  const isCleared = await withImpTransaction(deps.db, (trx) =>
    removeUnusedMoveSetHolds(trx, ticketId, deps.fileHolds),
  );

  // with no ticket, no later pass would drop the holds, so the undo fails and stays on record
  if (!isCleared) {
    throw new Error(`impd can't tell which holds of move ${ticketId} are still needed`);
  }
}
