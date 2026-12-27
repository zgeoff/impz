import type { DurableTransaction } from '../durable-tables';
import type { FinalStepOutput } from './define-operation';
import type { Operation, OperationStep } from './read-operation';
import { writeOperationEnd } from './write-operation-end';
import { writeStepWrites } from './write-step-writes';

interface FailedFinalStep<TTrx> {
  readonly operation: Operation;
  readonly step: OperationStep;
  readonly output: Extract<FinalStepOutput<TTrx>, { kind: 'failed' }>;
  readonly now: number;
}

export async function writeFailedFinalStep<TTrx extends DurableTransaction>(
  trx: TTrx,
  input: FailedFinalStep<TTrx>,
): Promise<void> {
  const operation = input.operation;
  const step = input.step;
  const output = input.output;
  const now = input.now;
  const error = { code: output.code, message: output.why };

  await writeStepWrites(trx, {
    operation,
    step,
    output,
    now,
    writes: [
      { kind: 'end-step', state: 'failed', error },
      { kind: 'run-step-write' },
      { kind: 'append-event', state: 'failed', error },
    ],
  });

  await writeOperationEnd(trx, {
    operation: { ...operation, currentStep: step.name },
    from: 'running',
    to: 'failed',
    error,
    now,
  });
}
