import type { DurableQueries } from '../durable-tables';
import { selectOperationRows, toOperations } from './read-operation';
import type { Operation } from './read-operation';

// Every operation of one kind, in any state, the oldest first. An operation that has ended stays
// until the pruner removes it, so a program can read what a finished operation held.
export async function readOperationsOfKind(db: DurableQueries, kind: string): Promise<Operation[]> {
  const rows = await selectOperationRows(db).where('operations.kind', '=', kind).execute();

  return toOperations(rows);
}
