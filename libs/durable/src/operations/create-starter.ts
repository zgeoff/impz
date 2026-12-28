import invariant from 'tiny-invariant';
import type { DurableTransaction } from '../durable-tables';
import type { JsonValue } from '../json-value';
import type { OperationRunner, OperationRunnerDeps } from './create-operation-runner';
import type { createParking } from './create-parking';
import type { OperationDefinition } from './define-operation';
import { queueOperation } from './queue-operation';
import { runInBackground } from './run-in-background';

interface StartDeps<TTrx extends DurableTransaction> extends Omit<
  OperationRunnerDeps<TTrx>,
  'definitions'
> {
  readonly definitions: ReadonlyMap<string, OperationDefinition<JsonValue, TTrx>>;
  readonly run: OperationRunner<TTrx>['run'];
  readonly guard: ReturnType<typeof createParking>['guard'];
}

export function createStarter<TTrx extends DurableTransaction>(
  deps: StartDeps<TTrx>,
): OperationRunner<TTrx>['start'] {
  const definitions = deps.definitions;
  const withTransaction = deps.withTransaction;
  const run = deps.run;

  return async (definition, input, check) => {
    invariant(
      definitions.get(definition.kind) === definition,
      `operation ${definition.kind} is not one of the runner's definitions`,
    );

    const outcome = await withTransaction(async (trx) => {
      await check?.(trx);

      return queueOperation(trx, definition, { ...input, now: deps.now() }, deps.ids);
    });

    deps.changes.notify();

    if (outcome.kind === 'queued') {
      if (
        input.parentStep !== undefined ||
        definition.steps.some((step) => step.refreshOnRetry === true)
      ) {
        deps.guard({
          id: outcome.operationId,
          kind: definition.kind,
          targetId: input.targetId,
          params: input.params,
        });
      }

      runInBackground(outcome.operationId, run, deps.log);
    }

    return outcome;
  };
}
