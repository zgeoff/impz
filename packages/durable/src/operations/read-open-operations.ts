import type { DurableQueries } from '../durable-tables';
import { selectOperationRows, toOperation } from './read-operation';
import type { Operation } from './read-operation';

export interface OpenOperationFilter {
  readonly kind?: string;
}

// An operation is open until it ends: queued or running, and a running one that is undoing still
// counts. The oldest comes first.
export async function readOpenOperations(
  db: DurableQueries,
  filter: OpenOperationFilter = {},
): Promise<Operation[]> {
  const base = selectOperationRows(db).where('operations.state', 'in', ['queued', 'running']);

  const rows = await (
    filter.kind === undefined ? base : base.where('operations.kind', '=', filter.kind)
  ).execute();

  const grouped = Map.groupBy(rows, (row) => row.id);

  return [...grouped.values()].flatMap((group) => {
    const [first] = group;

    return first === undefined ? [] : [toOperation(first, group)];
  });
}
