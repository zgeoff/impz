import type { DurableQueries } from '../durable-tables';
import type { JsonValue } from '../json-value';
import type { OperationDefinition } from './define-operation';
import { findFinalStep } from './find-final-step';
import { readOperation } from './read-operation';

// whether the operation has started its final step, from which nothing undoes it
export async function probeFinalStarted<TTrx>(
  queries: DurableQueries,
  id: string,
  definitions: ReadonlyMap<string, OperationDefinition<JsonValue, TTrx>>,
): Promise<boolean> {
  const operation = await readOperation(queries, id);

  if (operation === null) {
    return false;
  }

  const finalStep = findFinalStep(operation, definitions.get(operation.kind)?.steps ?? []);

  return finalStep !== undefined && finalStep.state !== 'queued';
}
