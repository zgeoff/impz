import type { DurableQueries } from '../durable-tables';

export async function readCancelRequested(db: DurableQueries, id: string): Promise<boolean> {
  const row = await db
    .selectFrom('operations')
    .select('cancel_requested')
    .where('id', '=', id)
    .executeTakeFirst();

  return row?.cancel_requested === 1;
}
