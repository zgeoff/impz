import type { ImpRecord } from './list-imps';
import type { ImpQueries } from './open-database';
import { toImpRecord } from './to-imp-record';

// the staged imp that a move ticket's receive created, if it has one
export async function readStagedImp(
  db: ImpQueries,
  ticketId: string,
): Promise<ImpRecord | undefined> {
  const row = await db
    .selectFrom('imps')
    .selectAll()
    .where('move_ticket_id', '=', ticketId)
    .executeTakeFirst();

  return row === undefined ? undefined : toImpRecord(row);
}
