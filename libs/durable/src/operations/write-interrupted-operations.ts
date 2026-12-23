import type { DurableQueries } from '../durable-tables';
import { readOpenOperations } from './read-open-operations';
import { writeOperationEnd } from './write-operation-end';

interface InterruptedOperationsInput {
  readonly message: string;
  readonly now: number;
}

// Fails every open operation and undoes nothing, for a copy of a database that no process has open:
// the effects of its operations belong to the database it was copied from.
export async function writeInterruptedOperations(
  db: DurableQueries,
  input: InterruptedOperationsInput,
): Promise<void> {
  for (const operation of await readOpenOperations(db)) {
    await writeOperationEnd(db, {
      operation,
      from: operation.state === 'queued' ? 'queued' : 'running',
      to: 'failed',
      error: { code: 'interrupted', message: input.message },
      now: input.now,
    });
  }
}
