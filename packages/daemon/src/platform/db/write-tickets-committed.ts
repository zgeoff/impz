import type { ImpQueries } from './open-database';
import { listReissueChain } from './read-move-ticket';

// Marks committed the ticket that staged the imp, and the tickets it was reissued from. Another
// ticket that names the same imp ID stays uncommitted. A staged imp that records no ticket, from
// before tickets were recorded on it, marks every ticket that names it.
export async function writeTicketsCommitted(
  db: ImpQueries,
  commit: Readonly<{ impId: string; ticketId: string | null; committedAt: number }>,
): Promise<void> {
  const ticketId = commit.ticketId;

  if (ticketId === null) {
    await db
      .updateTable('move_tickets')
      .set({ committed_at: commit.committedAt })
      .where('imp_id', '=', commit.impId)
      .execute();

    return;
  }

  const chain = await listReissueChain(db, ticketId);

  await db
    .updateTable('move_tickets')
    .set({ committed_at: commit.committedAt })
    .where('id', 'in', [ticketId, ...chain])
    .execute();
}
