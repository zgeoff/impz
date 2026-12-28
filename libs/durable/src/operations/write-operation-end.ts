import type { DurableQueries } from '../durable-tables';
import type { JsonValue } from '../json-value';
import { appendOperationEvent } from './append-operation-event';
import type { StepOutput } from './define-operation';
import { moveOperation } from './move-operation';
import type { Operation, OperationError } from './read-operation';

interface OperationEndInput {
  readonly operation: Operation;
  readonly result?: JsonValue | undefined;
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
      ...(input.result !== undefined && { result: JSON.stringify(input.result) }),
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

export async function commitSuccess<TTrx extends DurableQueries>(
  operation: Operation,
  prepare: (operation: Operation) => Promise<StepOutput<TTrx>>,
  commit: (write: (trx: TTrx) => Promise<void>) => Promise<void>,
  now: () => number,
): Promise<void> {
  const output = await prepare(operation);

  await commit(async (trx) => {
    await output.write?.(trx);

    await writeOperationEnd(trx, {
      operation,
      from: 'running',
      to: 'succeeded',
      error: null,
      now: now(),
      result: output.result,
    });
  });
}
