import type { DurableQueries } from '../durable-tables';

// Returns whether it recorded a cancel. The check, given the queries of the write, answers false to
// leave the operation as it is.
export async function writeCancelRequest<TQueries extends DurableQueries>(
  db: TQueries,
  id: string,
  check?: (queries: TQueries) => Promise<boolean>,
): Promise<boolean> {
  const isAllowed = await (check?.(db) ?? true);

  if (!isAllowed) {
    return false;
  }

  const result = await db
    .updateTable('operations')
    .set((eb) => ({ cancel_requested: 1, revision: eb('revision', '+', 1) }))
    .where('id', '=', id)
    .where('state', 'in', ['queued', 'running'])
    .where('cancel_requested', '=', 0)
    .executeTakeFirst();

  return result.numUpdatedRows === 1n;
}
