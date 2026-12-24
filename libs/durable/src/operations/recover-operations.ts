import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import { match } from 'ts-pattern';
import type { DurableTransaction } from '../durable-tables';
import type { JsonValue } from '../json-value';
import type { DurableLog } from '../types';
import { appendOperationEvent } from './append-operation-event';
import type { ChangeSignal } from './create-change-signal';
import type { OperationDefinition, RunnableStep } from './define-operation';
import { moveOperation } from './move-operation';
import { moveStep } from './move-step';
import { pickRecoveryMove, pickResolutionMove } from './pick-recovery-move';
import type { RecoveryMove } from './pick-recovery-move';
import { probeKnownSteps } from './probe-known-steps';
import { readOperation } from './read-operation';
import type { Operation, OperationError, OperationStep } from './read-operation';

interface RecoveryDeps<TTrx extends DurableTransaction> {
  readonly withTransaction: <T>(run: (trx: TTrx) => Promise<T>) => Promise<T>;
  readonly definitions: ReadonlyMap<string, OperationDefinition<JsonValue, TTrx>>;
  readonly changes: ChangeSignal;
  readonly now: () => number;
  readonly log: DurableLog;
}

// Writes the recovery move of each open operation, and runs each one whose definition does not
// defer its recovery
export async function recoverOperations<TTrx extends DurableTransaction>(
  deps: RecoveryDeps<TTrx>,
  run: (id: string) => Promise<void>,
): Promise<void> {
  const open = await deps.withTransaction((trx) =>
    trx
      .selectFrom('operations')
      .select(['id', 'kind'])
      .where('state', 'in', ['queued', 'running'])
      .orderBy('created_at')
      .orderBy('id')
      .execute(),
  );

  for (const row of open) {
    const operation = await deps.withTransaction((trx) => readOperation(trx, row.id));

    const steps = operation === null ? undefined : deps.definitions.get(operation.kind)?.steps;

    // the run of one that this version does not know logs it and leaves it open
    if (operation !== null && steps !== undefined && probeKnownSteps(operation, steps)) {
      const restartRules = new Map(steps.map((step) => [step.name, step.onRestart]));

      const move = await resolveMove(
        deps,
        operation,
        steps,
        pickRecoveryMove(operation, restartRules),
      );

      // the one trace of a crash mid-operation that outlives a resumed operation's end
      deps.log.warning('operation {operationId} of kind {kind} was open at startup: {move}', {
        operationId: operation.id,
        kind: operation.kind,
        move: move.kind,
      });

      await writeRecoveryMove(deps, operation, move);
    }
  }

  await Promise.all(
    open
      .filter((row) => deps.definitions.get(row.kind)?.isRecoveryDeferred !== true)
      .map((row) => run(row.id)),
  );
}

// Starts each open operation whose recovery was deferred, without waiting for any to end
export async function runDeferredOperations<TTrx extends DurableTransaction>(
  deps: RecoveryDeps<TTrx>,
  run: (id: string) => Promise<void>,
): Promise<void> {
  const open = await deps.withTransaction((trx) =>
    trx
      .selectFrom('operations')
      .select(['id', 'kind'])
      .where('state', 'in', ['queued', 'running'])
      .orderBy('created_at')
      .orderBy('id')
      .execute(),
  );

  const runQuietly = async (id: string): Promise<void> => {
    try {
      await run(id);
    } catch (error) {
      deps.log.warning('operation {operationId} stopped: {error}', {
        operationId: id,
        error: getErrorMessage(error),
      });
    }
  };

  for (const row of open) {
    if (deps.definitions.get(row.kind)?.isRecoveryDeferred === true) {
      ignoreRejection(runQuietly(row.id), 'runQuietly logs the failure');
    }
  }
}

async function resolveMove<TTrx extends DurableTransaction>(
  deps: RecoveryDeps<TTrx>,
  operation: Operation,
  steps: readonly RunnableStep<TTrx>[],
  move: RecoveryMove,
): Promise<RecoveryMove> {
  if (move.kind !== 'unknown-step') {
    return move;
  }

  const resolve = steps.find((step) => step.name === move.step.name)?.resolve;

  if (resolve === null || resolve === undefined) {
    return move;
  }

  try {
    const resolution = await resolve({
      operationId: operation.id,
      targetId: operation.targetId,
      params: operation.params,
      undoRecord: move.step.undoRecord,
    });

    return pickResolutionMove(move.step, resolution);
  } catch (error) {
    deps.log.warning('resolving step {step} of operation {operationId} failed: {error}', {
      step: move.step.name,
      operationId: operation.id,
      error: getErrorMessage(error),
    });

    return move;
  }
}

async function writeRecoveryMove<TTrx extends DurableTransaction>(
  deps: RecoveryDeps<TTrx>,
  operation: Operation,
  move: RecoveryMove,
): Promise<void> {
  await match(move)
    .with({ kind: 'resume' }, () => Promise.resolve())
    .with({ kind: 'succeed-step' }, (found) =>
      deps.withTransaction((trx) => writeSucceededStep(trx, operation, found.step, deps.now())),
    )
    .with({ kind: 'fail-step' }, (found) =>
      deps.withTransaction((trx) => writeInterruptedStep(trx, operation, found.step, deps.now())),
    )
    .with({ kind: 'fail-between-steps' }, (found) =>
      deps.withTransaction((trx) =>
        writeInterruptedBetweenSteps(trx, operation, found.step, deps.now()),
      ),
    )
    .with({ kind: 'unknown-step' }, (found) =>
      deps.withTransaction((trx) => writeUnknownStep(trx, operation, found.step, deps.now())),
    )
    .exhaustive();

  deps.changes.notify();
}

async function writeSucceededStep(
  trx: DurableTransaction,
  operation: Operation,
  step: OperationStep,
  at: number,
): Promise<void> {
  await moveStep(trx, {
    operationId: operation.id,
    position: step.position,
    from: 'running',
    to: 'succeeded',
    set: { ended_at: at },
  });

  await appendOperationEvent(trx, operation, {
    kind: 'operation.step',
    at,
    state: 'succeeded',
    step: step.name,
    error: null,
  });
}

async function writeInterruptedStep(
  trx: DurableTransaction,
  operation: Operation,
  step: OperationStep,
  at: number,
): Promise<void> {
  const error: OperationError = {
    code: 'interrupted',
    message: `the process stopped during step ${step.name}`,
  };

  await moveStep(trx, {
    operationId: operation.id,
    position: step.position,
    from: 'running',
    to: 'failed',
    set: { ended_at: at, error_code: error.code, error_message: error.message },
  });

  await moveOperation(trx, {
    id: operation.id,
    from: 'running',
    to: 'running',
    set: { ending: 'failed', error_code: error.code, error_message: error.message },
  });

  await appendOperationEvent(trx, operation, {
    kind: 'operation.step',
    at,
    state: 'failed',
    step: step.name,
    error,
  });
}

// the step never started, so it stays queued and only the operation ends
async function writeInterruptedBetweenSteps(
  trx: DurableTransaction,
  operation: Operation,
  step: OperationStep,
  at: number,
): Promise<void> {
  const error: OperationError = {
    code: 'interrupted',
    message: `the process stopped before step ${step.name}`,
  };

  await moveOperation(trx, {
    id: operation.id,
    from: 'running',
    to: 'running',
    set: { ending: 'failed', error_code: error.code, error_message: error.message },
  });

  await appendOperationEvent(trx, operation, {
    kind: 'operation.step',
    at,
    state: 'failed',
    step: step.name,
    error,
  });
}

async function writeUnknownStep(
  trx: DurableTransaction,
  operation: Operation,
  step: OperationStep,
  at: number,
): Promise<void> {
  const error: OperationError = {
    code: 'unknown',
    message: `the effect of step ${step.name} is unknown`,
  };

  await moveStep(trx, {
    operationId: operation.id,
    position: step.position,
    from: 'running',
    to: 'unknown',
    set: { ended_at: at, error_code: error.code, error_message: error.message },
  });

  await moveOperation(trx, {
    id: operation.id,
    from: 'running',
    to: 'unknown',
    set: { ended_at: at, error_code: error.code, error_message: error.message },
  });

  await appendOperationEvent(trx, operation, {
    kind: 'operation.step',
    at,
    state: 'unknown',
    step: step.name,
    error,
  });

  await appendOperationEvent(trx, operation, {
    kind: 'operation.ended',
    at,
    state: 'unknown',
    step: step.name,
    error,
  });
}
