import type { JsonValue } from '../json-value';
import type { RunnableStep, StepResult } from './define-operation';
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
  readonly stopping: AbortSignal | undefined;
}

export type StepEffect<TTrx> =
  | { readonly kind: 'ran'; readonly output: StepResult<TTrx> }
  | { readonly kind: 'failed'; readonly error: unknown };

export function createStepEffects<TTrx>() {
  const settled = new Map<
    string,
    { readonly position: number; readonly effect: StepEffect<TTrx> }
  >();

  const run = async (
    input: StepEffectInput<TTrx>,
    deps: StepEffectDeps,
  ): Promise<StepEffect<TTrx>> => {
    const id = input.operation.id;
    const previous = settled.get(id);

    if (previous?.position === input.step.position) {
      return previous.effect;
    }

    const effect = await runStepEffect(input, deps);

    // When an open child parks its parent, keep a failed nonrepeatable step's
    // original outcome until it can commit the failure and begin undo.
    const failed = effect.kind === 'failed' && input.runnable.onRestart === 'fail';

    const completed =
      input.runnable.kind !== 'plain' &&
      input.runnable.refreshOnRetry !== true &&
      effect.kind === 'ran' &&
      effect.output?.kind !== 'unsettled';

    if (failed || completed) {
      settled.set(id, { position: input.step.position, effect });
    }

    return effect;
  };

  return { run, forget: (id: string) => settled.delete(id) };
}

async function runStepEffect<TTrx>(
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
        stopping: deps.stopping,
      }),
    );

    return { kind: 'ran', output };
  } catch (error) {
    return { kind: 'failed', error };
  }
}
