import type { RunnableStep } from './define-operation';
import type { Operation, OperationStep } from './read-operation';

// the operation's final step, or undefined when its definition has none
export function findFinalStep<TTrx>(
  operation: Operation,
  steps: readonly RunnableStep<TTrx>[],
): OperationStep | undefined {
  const position = steps.findIndex((step) => step.isFinal);

  return position === -1 ? undefined : operation.steps[position];
}
