import type { DurableTransaction } from '../durable-tables';
import type { ChangeSignal } from './create-change-signal';
import type { RunnableStep } from './define-operation';
import { prepareStepStart } from './prepare-step-start';
import { probeCancelRequested } from './probe-cancel-requested';
import type { Operation, OperationStep } from './read-operation';
import { writeStepStart } from './write-step-start';
import type { WriteFailure } from './write-step-start';

interface StartStepDeps<TTrx> {
  readonly withTransaction: <T>(run: (trx: TTrx) => Promise<T>) => Promise<T>;
  readonly changes: ChangeSignal;
  readonly now: () => number;
}

interface StartStepInput<TTrx> {
  readonly operation: Operation;
  readonly runnable: RunnableStep<TTrx>;
  readonly step: OperationStep;
  readonly signal: AbortSignal;
}

export async function startStep<TTrx extends DurableTransaction>(
  deps: StartStepDeps<TTrx>,
  input: StartStepInput<TTrx>,
): Promise<
  | { readonly kind: 'started' }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'failed'; readonly error: unknown }
> {
  const operation = input.operation;
  const step = input.step;
  const signal = input.signal;
  const runnable = input.runnable;

  const prepared = await prepareStepStart(operation, runnable);

  if (prepared.kind === 'failed') {
    return prepared;
  }

  if (signal.aborted) {
    return { kind: 'cancelled' };
  }

  const writeFailure: WriteFailure = { hasFailed: false };

  try {
    const started = await deps.withTransaction((trx) =>
      writeUncancelledStepStart(trx, {
        operation,
        step,
        write: prepared.write,
        failure: writeFailure,
        now: deps.now(),
      }),
    );

    if (!started) {
      return { kind: 'cancelled' };
    }

    deps.changes.notify();

    return { kind: 'started' };
  } catch (error) {
    if (writeFailure.hasFailed) {
      return { kind: 'failed', error: writeFailure.error };
    }

    throw error;
  }
}

// Starts the step, unless a cancel is stored. Both sit in one transaction, so no cancel lands between
// the check and the start.
async function writeUncancelledStepStart<TTrx extends DurableTransaction>(
  trx: TTrx,
  input: Parameters<typeof writeStepStart<TTrx>>[1],
): Promise<boolean> {
  const isCancelled = await probeCancelRequested(trx, input.operation.id);

  if (isCancelled) {
    return false;
  }

  await writeStepStart(trx, input);

  return true;
}
