import type { DurableTransaction } from '../durable-tables';
import { moveOperation } from './move-operation';
import { moveStep } from './move-step';
import type { Operation, OperationStep } from './read-operation';

export interface WriteFailure {
  error?: unknown;
  hasFailed: boolean;
}

interface StepStartInput<TTrx> {
  readonly operation: Operation;
  readonly step: OperationStep;
  readonly write: ((trx: TTrx) => Promise<void>) | undefined;
  readonly failure: WriteFailure;
  readonly now: number;
}

// the step's own write runs last: when it throws, `failure` says so, and the caller tells it
// from a database error
export async function writeStepStart<TTrx extends DurableTransaction>(
  trx: TTrx,
  input: StepStartInput<TTrx>,
): Promise<void> {
  await moveStep(trx, {
    operationId: input.operation.id,
    position: input.step.position,
    from: 'queued',
    to: 'running',
    set: { started_at: input.now },
  });

  await moveOperation(trx, {
    id: input.operation.id,
    from: 'running',
    to: 'running',
    set: { current_step: input.step.name },
  });

  try {
    await input.write?.(trx);
  } catch (error) {
    input.failure.error = error;
    input.failure.hasFailed = true;
    throw error;
  }
}
