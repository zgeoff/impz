import type { ImpQueries } from '../../platform/db/open-database';
import type { SendTicketRecord } from '../../platform/db/read-send-ticket';
import { MoveRequestError } from './move-request-error';
import { readSendFetched } from './read-send-fetched';

// Moves an open ticket to `fetched` once its reads make a whole fetch, and answers the ticket as it
// stands. It reads `now` after its own read, just before the update, and the update skips a ticket
// expired at that time; that refusal answers GONE. Run it in the accept's transaction.
export async function writeSendFetched(
  db: ImpQueries,
  ticket: Readonly<SendTicketRecord>,
  now: () => number,
): Promise<SendTicketRecord> {
  const settled = await readSendFetched(db, ticket);

  if (settled.phase === ticket.phase) {
    return settled;
  }

  const nowMs = now();

  const written = await db
    .updateTable('move_send_tickets')
    .set({ phase: 'fetched' })
    .where('id', '=', ticket.id)
    .where('phase', '=', 'open')
    .where('expires_at', '>', nowMs)
    .executeTakeFirst();

  if (written.numUpdatedRows === 0n) {
    throw new MoveRequestError('GONE', 'this move ticket expired before its fetch was settled');
  }

  return settled;
}
