import type { JsonValue } from '../json-value';
import type { RunnableStep, StepOutput } from './define-operation';
import type { Operation, OperationStep } from './read-operation';

interface StepEffectInput<TTrx> {
  readonly operation: Operation;
  readonly runnable: RunnableStep<TTrx>;
  readonly step: OperationStep;
  readonly signal: AbortSignal;
}

interface StepEffectDeps {
  readonly withRunning: <T>(task: () => Promise<T>) => Promise<T>;
  readonly writeUndo: (record: JsonValue) => Promise<void>;
}

export type StepEffect<TTrx> =
  | { readonly kind: 'ran'; readonly output: StepOutput<TTrx> | undefined }
  | { readonly kind: 'failed'; readonly error: unknown };

export async function runStepEffect<TTrx>(
  input: StepEffectInput<TTrx>,
  deps: StepEffectDeps,
): Promise<StepEffect<TTrx>> {
  try {
    const output = await deps.withRunning(() =>
      input.runnable.run({
        operationId: input.operation.id,
        targetId: input.operation.targetId,
        params: input.operation.params,
        signal: input.signal,
        undoRecord: input.step.undoRecord,
        writeUndo: deps.writeUndo,
      }),
    );

    return { kind: 'ran', output };
  } catch (error) {
    return { kind: 'failed', error };
  }
}
