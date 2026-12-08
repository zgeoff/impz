import type { ImpQueries } from '../../platform/db/open-database';
import { readSendTicket } from '../../platform/db/read-send-ticket';
import { readSendProgress } from './read-send-progress';

// Records that the receiver read a blob of the ticket's set to its end; the read that completes the
// closure moves the ticket to `fetched` in the same transaction. Neither write lands on a ticket
// expired at `nowMs`, so a stream that ends after the expiry changes nothing.
export async function writeSendRead(
  db: ImpQueries,
  read: Readonly<{ ticketId: string; digest: string; nowMs: number }>,
): Promise<void> {
  await db
    .insertInto('move_send_reads')
    .columns(['ticket_id', 'digest'])
    .expression((eb) =>
      eb
        .selectFrom('move_send_tickets')
        .select(['move_send_tickets.id as ticket_id', eb.val(read.digest).as('digest')])
        .where('move_send_tickets.id', '=', read.ticketId)
        .where('move_send_tickets.expires_at', '>', read.nowMs),
    )
    .onConflict((conflict) => conflict.columns(['ticket_id', 'digest']).doNothing())
    .execute();

  const ticket = await readSendTicket(db, read.ticketId);

  if (ticket?.phase !== 'open' || ticket.outcome !== null) {
    return;
  }

  const progress = await readSendProgress(db, ticket);

  if (progress !== null && [...progress.closure.keys()].every((each) => progress.read.has(each))) {
    await db
      .updateTable('move_send_tickets')
      .set({ phase: 'fetched' })
      .where('id', '=', read.ticketId)
      .where('phase', '=', 'open')
      .where('expires_at', '>', read.nowMs)
      .execute();
  }
}
