import type { DurableQueries } from '../durable-tables';
import type { OperationError } from './read-operation';
import { readOperation } from './read-operation';
import { writeOperationEnd } from './write-operation-end';

interface AbandonInput {
  readonly id: string;
  readonly error: OperationError;
  readonly now: number;
}

// Ends an open operation as failed and undoes nothing, in the transaction that removes its target.
// The caller holds what the operation's run would need, so no run is under way.
export async function writeAbandonedOperation(
  db: DurableQueries,
  input: Readonly<AbandonInput>,
): Promise<void> {
  const operation = await readOperation(db, input.id);

  if (operation?.state === 'queued' || operation?.state === 'running') {
    await writeOperationEnd(db, {
      operation,
      from: operation.state,
      to: 'failed',
      error: input.error,
      now: input.now,
    });
  }
}
