import type { ImpQueries } from './open-database';

// Marks committed the ticket that staged the imp. Another ticket that names the same imp ID stays
// uncommitted. A staged imp that records no ticket, from before tickets were recorded on it, marks
// every ticket that names it.
export async function writeTicketsCommitted(
  db: ImpQueries,
  commit: Readonly<{ impId: string; ticketId: string | null; committedAt: number }>,
): Promise<void> {
  const ticketId = commit.ticketId;
  const marked = db.updateTable('move_tickets').set({ committed_at: commit.committedAt });

  await (
    ticketId === null
      ? marked.where('imp_id', '=', commit.impId)
      : marked.where('id', '=', ticketId)
  ).execute();
}
