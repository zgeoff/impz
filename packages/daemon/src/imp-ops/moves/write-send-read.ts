import type { ImpQueries } from '../../platform/db/open-database';
import { readSendTicket } from '../../platform/db/read-send-ticket';
import { readSendProgress } from './read-send-progress';

// Records that the receiver read a blob of the ticket's set to its end. The read that completes
// the set's closure moves the ticket from `open` to `fetched`, in the same transaction.
export async function writeSendRead(
  db: ImpQueries,
  ticketId: string,
  digest: string,
): Promise<void> {
  await db
    .insertInto('move_send_reads')
    .values({ ticket_id: ticketId, digest })
    .onConflict((conflict) => conflict.columns(['ticket_id', 'digest']).doNothing())
    .execute();

  const ticket = await readSendTicket(db, ticketId);

  if (ticket?.phase !== 'open' || ticket.outcome !== null) {
    return;
  }

  const progress = await readSendProgress(db, ticket);

  if (progress !== null && [...progress.closure.keys()].every((each) => progress.read.has(each))) {
    await db
      .updateTable('move_send_tickets')
      .set({ phase: 'fetched' })
      .where('id', '=', ticketId)
      .where('phase', '=', 'open')
      .execute();
  }
}
