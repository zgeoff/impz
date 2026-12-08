import type { ImpQueries } from '../../platform/db/open-database';
import { readSendTicket } from '../../platform/db/read-send-ticket';
import type { SendTicketRecord } from '../../platform/db/read-send-ticket';
import { readSendProgress } from './read-send-progress';

// The sender cannot tell a part that the receiver skips from one it has not reached yet, so only
// the receiver's accept runs this, after its fetch ended.
export async function writeSendFetched(
  db: ImpQueries,
  ticket: Readonly<SendTicketRecord>,
): Promise<SendTicketRecord> {
  if (ticket.phase !== 'open' || ticket.outcome !== null) {
    return ticket;
  }

  const progress = await readSendProgress(db, ticket);

  if (progress === null) {
    return ticket;
  }

  const parts = new Map<string, boolean[]>();

  for (const blob of progress.closure.values()) {
    const isRead = progress.read.has(blob.digest);

    if (blob.origin.kind === 'text') {
      if (!isRead) {
        return ticket;
      }

      continue;
    }

    const key = blob.origin.storageKey;

    parts.set(key, [...(parts.get(key) ?? []), isRead]);
  }

  if (![...parts.values()].every((each) => each.every(Boolean) || !each.some(Boolean))) {
    return ticket;
  }

  await db
    .updateTable('move_send_tickets')
    .set({ phase: 'fetched' })
    .where('id', '=', ticket.id)
    .where('phase', '=', 'open')
    .execute();

  const settled = await readSendTicket(db, ticket.id);

  return settled ?? ticket;
}
