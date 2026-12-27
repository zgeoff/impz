import type { ImpQueries } from '../../platform/db/open-database';

export async function readSendingTicket(db: ImpQueries, id: string, moved = false) {
  const outcome = moved ? ('moved' as const) : null;

  const tickets = await db
    .selectFrom('move_send_tickets as tickets')
    .leftJoin('move_send_outcomes as outcomes', 'outcomes.ticket_id', 'tickets.id')
    .select('tickets.id')
    .where('tickets.imp_id', '=', id)
    .where('outcomes.outcome', 'is', outcome)
    .limit(2)
    .execute();

  return tickets.length === 1 ? (tickets[0]?.id ?? null) : null;
}
