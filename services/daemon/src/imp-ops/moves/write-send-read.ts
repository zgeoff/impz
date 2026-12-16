import invariant from 'tiny-invariant';
import type { ImpQueries } from '../../platform/db/open-database';
import { readSendTicket } from '../../platform/db/read-send-ticket';
import { readSendProgress } from './read-send-progress';

// Records that the receiver read a blob of the ticket's set to its end; the read that completes the
// closure moves the ticket to `fetched` in the same transaction. A ticket expired at `nowMs` gets
// neither write, so a stream that ends after the expiry changes nothing.
export async function writeSendRead(
  db: ImpQueries,
  read: Readonly<{ ticketId: string; digest: string; nowMs: number }>,
): Promise<void> {
  const ticket = await readSendTicket(db, read.ticketId);

  if (ticket === undefined || ticket.expires_at <= read.nowMs) {
    return;
  }

  const known = await db
    .selectFrom('move_send_reads')
    .select('digest')
    .where('ticket_id', '=', ticket.id)
    .where('digest', '=', read.digest)
    .executeTakeFirst();

  if (known === undefined) {
    const inserted = await db
      .insertInto('move_send_reads')
      .values({ ticket_id: ticket.id, digest: read.digest })
      .executeTakeFirst();

    invariant(
      inserted.numInsertedOrUpdatedRows === 1n,
      `ticket ${ticket.id}: its read was not recorded`,
    );
  }

  if (ticket.phase !== 'open' || ticket.outcome !== null) {
    return;
  }

  const progress = await readSendProgress(db, ticket);

  if (progress !== null && [...progress.closure.keys()].every((each) => progress.read.has(each))) {
    const written = await db
      .updateTable('move_send_tickets')
      .set({ phase: 'fetched' })
      .where('id', '=', ticket.id)
      .where('phase', '=', 'open')
      .executeTakeFirst();

    invariant(written.numUpdatedRows === 1n, `ticket ${ticket.id}: its last read wrote no phase`);
  }
}
