import type { ImpQueries } from './open-database';
import type { SendOutcome } from './types';

// Writes the one outcome of a ticket, and reads back the outcome on record: the first writer wins,
// so a call that loses the race answers with the winner's. Run it in the transaction that makes
// the rest of the outcome's changes.
export async function writeSendOutcome(
  db: ImpQueries,
  ticketId: string,
  outcome: SendOutcome,
  atMs: number,
): Promise<SendOutcome> {
  await db
    .insertInto('move_send_outcomes')
    .values({ ticket_id: ticketId, outcome, at_ms: atMs })
    .onConflict((conflict) => conflict.column('ticket_id').doNothing())
    .execute();

  const recorded = await db
    .selectFrom('move_send_outcomes')
    .select('outcome')
    .where('ticket_id', '=', ticketId)
    .executeTakeFirstOrThrow();

  return recorded.outcome;
}
