import { listMoveTickets, updateMoveTicket } from '../../platform/db/read-move-ticket';
import type { SeedDeps } from './types';

// Move tickets that never got a receipt, as a crash before the receive's commit leaves them.
export async function seedReceiptlessMoveTickets(deps: SeedDeps): Promise<void> {
  const tickets = await listMoveTickets(deps.db);

  for (const ticket of tickets) {
    await updateMoveTicket(deps.db, ticket.id, { receipt: null });
  }
}
