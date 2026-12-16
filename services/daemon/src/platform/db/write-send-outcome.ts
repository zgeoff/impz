import type { ImpQueries } from './open-database';
import type { SendOutcome, SendWriteBound } from './types';

// Writes a ticket's one outcome and answers the outcome on record, the first writer's. A write
// bound to the expiry skips, in the same statement, a ticket expired at `atMs`, and answers null
// when none is on record. Run it in the transaction that makes the outcome's other changes.
export async function writeSendOutcome(
  db: ImpQueries,
  ticketId: string,
  outcome: SendOutcome,
  write: Readonly<{ atMs: number; bound: SendWriteBound }>,
): Promise<SendOutcome | null> {
  await db
    .insertInto('move_send_outcomes')
    .columns(['ticket_id', 'outcome', 'at_ms'])
    .expression((eb) => {
      const ticket = eb
        .selectFrom('move_send_tickets')
        .select([
          'move_send_tickets.id as ticket_id',
          eb.val(outcome).as('outcome'),
          eb.val(write.atMs).as('at_ms'),
        ])
        .where('move_send_tickets.id', '=', ticketId);

      return write.bound === 'before-expiry'
        ? ticket.where('move_send_tickets.expires_at', '>', write.atMs)
        : ticket;
    })
    .onConflict((conflict) => conflict.column('ticket_id').doNothing())
    .execute();

  const recorded = await db
    .selectFrom('move_send_outcomes')
    .select('outcome')
    .where('ticket_id', '=', ticketId)
    .executeTakeFirst();

  return recorded?.outcome ?? null;
}
