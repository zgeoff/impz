import invariant from 'tiny-invariant';
import type { JsonValue } from '../json-value';
import type { OperationDefinition, RunnableStep } from './define-operation';
import type { OperationStep } from './read-operation';

export function getRunnableStep<TTrx>(
  definition: OperationDefinition<JsonValue, TTrx>,
  step: OperationStep,
): RunnableStep<TTrx> {
  const runnable = definition.steps[step.position];

  invariant(
    runnable?.name === step.name,
    `operation ${definition.kind} has no step ${step.name} at position ${step.position}`,
  );

  return runnable;
}
