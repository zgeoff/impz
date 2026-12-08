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

  for (const blob of progress.closure.values()) {
    if (blob.origin.kind === 'text' && !progress.read.has(blob.digest)) {
      return ticket;
    }
  }

  // an artifact that the receiver holds has none of its parts read, except a part that it shares
  // with an artifact that the receiver read to its end
  const readInFull = progress.artifactParts.filter((parts) =>
    [...parts].every((digest) => progress.read.has(digest)),
  );

  const covered = new Set<string>();

  for (const parts of readInFull) {
    for (const digest of parts) {
      covered.add(digest);
    }
  }

  const isSettled = progress.artifactParts.every((parts) =>
    [...parts].every((digest) => !progress.read.has(digest) || covered.has(digest)),
  );

  if (!isSettled) {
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
