import type { DurableTransaction } from '../durable-tables';
import type { PreparedStepStart } from './prepare-step-start';
import { probeCancelRequested } from './probe-cancel-requested';
import type { Operation, OperationStep } from './read-operation';
import { writeOperationStart } from './write-operation-start';
import { writeStepStart } from './write-step-start';
import type { WriteFailure } from './write-step-start';

interface FirstStepInput<TTrx> {
  readonly operation: Operation;
  readonly first: OperationStep | undefined;
  readonly prepared: PreparedStepStart<TTrx> | undefined;
  readonly isAborted: boolean;
  readonly failure: WriteFailure;
  readonly now: number;
}

// the operation's move to running goes first, and the first step starts with it unless a cancel
// is pending
export async function writeOperationFirstStep<TTrx extends DurableTransaction>(
  trx: TTrx,
  input: FirstStepInput<TTrx>,
): Promise<void> {
  await writeOperationStart(trx, { operation: input.operation, now: input.now });

  const isCancelStored = await probeCancelRequested(trx, input.operation.id);

  if (
    input.first === undefined ||
    input.prepared?.kind !== 'ready' ||
    input.isAborted ||
    isCancelStored
  ) {
    return;
  }

  await writeStepStart(trx, {
    operation: input.operation,
    step: input.first,
    write: input.prepared.write,
    failure: input.failure,
    now: input.now,
  });
}
