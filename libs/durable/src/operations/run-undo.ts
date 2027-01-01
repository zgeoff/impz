import invariant from 'tiny-invariant';
import type { DurableTransaction } from '../durable-tables';
import type { ActiveRuns } from './create-active-runs';
import type { RunnableStep } from './define-operation';
import type { Operation, OperationStep } from './read-operation';
import { writeStepUndone } from './write-step-undone';

interface UndoInput<TTrx> {
  readonly operation: Operation;
  readonly runnable: RunnableStep<TTrx>;
  readonly step: OperationStep;
  readonly signal: AbortSignal;
}

interface UndoDeps<TTrx> {
  readonly readReady: (id: string) => Promise<Operation | null>;
  readonly runs: ActiveRuns;
  readonly commit: (write: (trx: TTrx) => Promise<void>) => Promise<void>;
  readonly now: () => number;
  readonly stopping: AbortSignal | undefined;
}

export async function runUndo<TTrx extends DurableTransaction>(
  input: UndoInput<TTrx>,
  deps: UndoDeps<TTrx>,
): Promise<void> {
  const operation = input.operation;
  const step = input.step;
  const signal = input.signal;
  const undo = input.runnable.undo;

  invariant(undo !== null, `step ${step.name} has no undo`);

  const write = await deps.runs.withRunning(() =>
    undo({
      operationId: operation.id,
      targetId: operation.targetId,
      params: operation.params,
      signal,
      undoRecord: step.undoRecord,
      stopping: deps.stopping,
    }),
  );

  if ((await deps.readReady(operation.id)) === null) {
    return;
  }

  await deps.commit(async (trx) => {
    await write?.(trx);

    await writeStepUndone(trx, {
      operationId: operation.id,
      position: step.position,
      at: deps.now(),
    });
  });
}
