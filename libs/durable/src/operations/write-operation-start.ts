import type { DurableQueries } from '../durable-tables';
import { moveOperation } from './move-operation';
import type { Operation } from './read-operation';

interface OperationStartInput {
  readonly operation: Operation;
  readonly now: number;
}

export async function writeOperationStart(
  db: DurableQueries,
  input: OperationStartInput,
): Promise<void> {
  await moveOperation(db, {
    id: input.operation.id,
    from: 'queued',
    to: 'running',
    set: { started_at: input.now },
  });
}
