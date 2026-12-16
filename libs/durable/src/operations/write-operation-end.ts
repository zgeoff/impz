import type { DurableQueries } from '../durable-tables';
import { appendOperationEvent } from './append-operation-event';
import { moveOperation } from './move-operation';
import type { Operation, OperationError } from './read-operation';

interface OperationEndInput {
  readonly operation: Operation;
  readonly from: 'queued' | 'running';
  readonly to: 'succeeded' | 'failed' | 'cancelled';
  readonly error: OperationError | null;
  readonly now: number;
}

export async function writeOperationEnd(
  db: DurableQueries,
  input: OperationEndInput,
): Promise<void> {
  await moveOperation(db, {
    id: input.operation.id,
    from: input.from,
    to: input.to,
    set: {
      ended_at: input.now,
      current_step: input.to === 'succeeded' ? null : input.operation.currentStep,
      error_code: input.error?.code ?? null,
      error_message: input.error?.message ?? null,
    },
  });

  await appendOperationEvent(db, input.operation, {
    kind: 'operation.ended',
    at: input.now,
    state: input.to,
    step: null,
    error: input.error,
  });
}
