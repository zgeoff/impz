import { match } from 'ts-pattern';
import type { DurableTransaction } from '../durable-tables';
import type { StepWrite } from './build-step-writes';
import type { StepOutput } from './define-operation';
import { moveOperation } from './move-operation';
import { moveStep } from './move-step';
import type { Operation, OperationStep } from './read-operation';
import { writeStepEffectDone } from './write-step-effect-done';

interface StepWritesInput<TTrx> {
  readonly operation: Operation;
  readonly step: OperationStep;
  readonly output: StepOutput<TTrx> | undefined;
  readonly writes: readonly StepWrite[];
  readonly now: number;
}

export async function writeStepWrites<TTrx extends DurableTransaction>(
  trx: TTrx,
  input: StepWritesInput<TTrx>,
): Promise<void> {
  for (const write of input.writes) {
    await match(write)
      .with({ kind: 'mark-effect-done' }, () =>
        writeStepEffectDone(trx, {
          operationId: input.operation.id,
          position: input.step.position,
        }),
      )
      .with({ kind: 'end-step' }, (end) =>
        moveStep(trx, {
          operationId: input.operation.id,
          position: input.step.position,
          from: 'running',
          to: end.state,
          set: {
            ended_at: input.now,
            ...(end.error === null
              ? {}
              : { error_code: end.error.code, error_message: end.error.message }),
          },
        }),
      )
      .with({ kind: 'run-step-write' }, async () => {
        await input.output?.write?.(trx);
      })
      .with({ kind: 'save-result' }, (save) =>
        moveOperation(trx, {
          id: input.operation.id,
          from: 'running',
          to: 'running',
          set: { result: JSON.stringify(save.result) },
        }),
      )
      .with({ kind: 'set-ending' }, (set) =>
        moveOperation(trx, {
          id: input.operation.id,
          from: 'running',
          to: 'running',
          set: {
            ending: set.ending,
            error_code: set.error.code,
            error_message: set.error.message,
          },
        }),
      )
      .exhaustive();
  }
}
