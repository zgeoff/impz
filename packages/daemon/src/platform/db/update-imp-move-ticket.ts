import type { ImpQueries } from './open-database';

// hands a staged imp to the ticket that replaces its ticket, such as a reissued one
export async function updateImpMoveTicket(
  db: ImpQueries,
  id: string,
  ticketId: string,
): Promise<void> {
  await db
    .updateTable('imps')
    .set({ move_ticket_id: ticketId })
    .where('id', '=', id)
    .where('move_state', '=', 'receiving')
    .execute();
}
