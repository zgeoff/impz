import type { ImpQueries } from '../../platform/db/open-database';
import { readSendTicket } from '../../platform/db/read-send-ticket';
import { OciIndexSchema } from '../artifact-sets/oci-index-schema';
import { readSetBlobs } from '../artifact-sets/read-set-blobs';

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

  const stored = await db
    .selectFrom('set_indexes')
    .select('index_json')
    .where('name', '=', ticket.set_name)
    .executeTakeFirst();

  if (stored === undefined) {
    return;
  }

  const closure = await readSetBlobs(db, OciIndexSchema.parse(JSON.parse(stored.index_json)));

  const reads = await db
    .selectFrom('move_send_reads')
    .select('digest')
    .where('ticket_id', '=', ticketId)
    .execute();

  const read = new Set(reads.map((row) => row.digest));

  if ([...closure.keys()].every((each) => read.has(each))) {
    await db
      .updateTable('move_send_tickets')
      .set({ phase: 'fetched' })
      .where('id', '=', ticketId)
      .where('phase', '=', 'open')
      .execute();
  }
}
