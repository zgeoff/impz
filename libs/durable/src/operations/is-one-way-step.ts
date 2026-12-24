import type { RunnableStep } from './define-operation';
import { findFinalStep } from './find-final-step';
import type { Operation, OperationStep } from './read-operation';

// whether the step is the operation's final one or comes after it, so no undo reaches it
export function isOneWayStep<TTrx>(
  operation: Operation,
  steps: readonly RunnableStep<TTrx>[],
  step: OperationStep,
): boolean {
  const finalStep = findFinalStep(operation, steps);

  return finalStep !== undefined && step.position >= finalStep.position;
}
