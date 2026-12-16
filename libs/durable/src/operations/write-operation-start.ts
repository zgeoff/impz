import type { DurableQueries } from '../durable-tables';
import { appendOperationEvent } from './append-operation-event';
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

  await appendOperationEvent(db, input.operation, {
    kind: 'operation.started',
    at: input.now,
    state: 'running',
    step: null,
    error: null,
  });
}
