import type { DurableTransaction } from '../durable-tables';
import type { StepWrite } from './build-step-writes';
import type { StepOutput } from './define-operation';
import type { PreparedStepStart } from './prepare-step-start';
import { probeCancelRequested } from './probe-cancel-requested';
import type { Operation, OperationStep } from './read-operation';
import { writeOperationEnd } from './write-operation-end';
import type { WriteFailure } from './write-step-start';
import { writeStepStart } from './write-step-start';
import { writeStepWrites } from './write-step-writes';

export interface FinishedStepProgress {
  hasEnded: boolean;
}

interface FinishedStepInput<TTrx> {
  readonly operation: Operation;
  readonly step: OperationStep;
  readonly output: StepOutput<TTrx> | undefined;
  readonly writes: readonly StepWrite[];
  readonly next: OperationStep | undefined;
  readonly prepared: PreparedStepStart<TTrx> | undefined;
  readonly isAborted: boolean;
  readonly progress: FinishedStepProgress;
  readonly failure: WriteFailure;
  readonly now: number;
}

// the step's end goes first, and `progress` says it was written: a later error rolls it back, and
// the caller commits it alone
export async function writeFinishedStep<TTrx extends DurableTransaction>(
  trx: TTrx,
  input: FinishedStepInput<TTrx>,
): Promise<void> {
  await writeStepWrites(trx, {
    operation: input.operation,
    step: input.step,
    output: input.output,
    writes: input.writes,
    now: input.now,
  });

  input.progress.hasEnded = true;

  const isCancelStored = await probeCancelRequested(trx, input.operation.id);

  if (input.isAborted || isCancelStored) {
    return;
  }

  if (input.next === undefined) {
    await writeOperationEnd(trx, {
      operation: input.operation,
      from: 'running',
      to: 'succeeded',
      error: null,
      now: input.now,
    });
  } else if (input.prepared?.kind === 'ready') {
    await writeStepStart(trx, {
      operation: input.operation,
      step: input.next,
      write: input.prepared.write,
      failure: input.failure,
      now: input.now,
    });
  }
}
