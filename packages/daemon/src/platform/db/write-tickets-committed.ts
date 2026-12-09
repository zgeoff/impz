import type { ImpQueries } from './open-database';

// Marks committed the ticket that staged the imp, and the tickets it was reissued from, which carry
// its receipt. Another ticket that names the same imp ID stays uncommitted. A staged imp from
// before tickets were recorded on it marks every ticket that names it.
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

  const owner = await db
    .selectFrom('move_tickets')
    .select('receipt')
    .where('id', '=', ticketId)
    .executeTakeFirst();

  const receipt = owner?.receipt ?? null;

  await db
    .updateTable('move_tickets')
    .set({ committed_at: commit.committedAt })
    .where((eb) =>
      eb.or([
        eb('id', '=', ticketId),
        ...(receipt === null
          ? []
          : [eb.and([eb('imp_id', '=', commit.impId), eb('receipt', '=', receipt)])]),
      ]),
    )
    .execute();
}
