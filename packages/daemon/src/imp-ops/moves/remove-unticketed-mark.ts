import { writeImpMove } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { removeMoveSend } from '../../platform/db/read-move-send';
import { readOpenSendTicket } from '../../platform/db/read-send-ticket';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { abortTicketedImp } from './abort-ticketed-imp';
import type { SendTickets } from './create-send-tickets';

// Takes the imp's move mark and stream record off in the same transaction that finds no open send
// ticket for it, so a ticket that a start recorded meanwhile is never left open beside a cleared
// mark. Returns false, and writes nothing, when a ticket exists: the ticket owns the move then.
/* @internal */
export function removeUnticketedMark(db: ImpDatabase, impId: string): Promise<boolean> {
  return withImpTransaction(db, async (trx, at) => {
    if ((await readOpenSendTicket(trx, impId)) !== undefined) {
      return false;
    }

    await writeImpMove(trx, at, impId, null);
    await removeMoveSend(trx, impId);

    return true;
  });
}

// Clears the imp's mark, or, when a start recorded its ticket after the caller's read, aborts that
// ticket, so a ticket never stays open beside a cleared mark.
export async function removeMarkOrAbortTicket(
  deps: Readonly<{ db: ImpDatabase; tickets: Pick<SendTickets, 'readImpTicket' | 'abortTicket'> }>,
  imp: ImpRecord,
): Promise<void> {
  const isCleared = await removeUnticketedMark(deps.db, imp.id);

  if (isCleared) {
    return;
  }

  const landed = await deps.tickets.readImpTicket(imp.id);

  if (landed !== undefined) {
    await abortTicketedImp(deps.tickets, imp, landed);
  }
}
