import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import type { DurableTransaction } from '../durable-tables';
import type { JsonValue } from '../json-value';
import type { DurableLog } from '../types';
import { buildFinishedWrites } from './build-finished-writes';
import { buildStepWrites } from './build-step-writes';
import type { StepWrite } from './build-step-writes';
import { collectUndoable } from './collect-undoable';
import { createActiveRuns } from './create-active-runs';
import type { ChangeSignal } from './create-change-signal';
import type { OperationDefinition, RunnableStep, StepOutput } from './define-operation';
import { findFinalStep } from './find-final-step';
import { getRunnableStep } from './get-runnable-step';
import { isOneWayStep } from './is-one-way-step';
import { logUnknownOperation } from './log-unknown-operation';
import { logUnsettledStep } from './log-unsettled-step';
import { moveOperation } from './move-operation';
import { pickNextMove } from './pick-next-move';
import type { NextMove } from './pick-next-move';
import { prepareStepStart } from './prepare-step-start';
import { probeCancelRequested } from './probe-cancel-requested';
import { probeKnownSteps } from './probe-known-steps';
import { queueOperation } from './queue-operation';
import type { OperationInput, QueueOutcome } from './queue-operation';
import { readOperation } from './read-operation';
import type { Operation, OperationError, OperationStep } from './read-operation';
import { recoverOperations, runDeferredOperations } from './recover-operations';
import { runStepEffect } from './run-step-effect';
import type { StepEffect } from './run-step-effect';
import { StepUnchangedError } from './step-unchanged-error';
import type { FinishedStep, OperationIdSource } from './types';
import { writeAllowedCancel } from './write-allowed-cancel';
import { writeFinishedStep } from './write-finished-step';
import type { FinishedStepProgress } from './write-finished-step';
import { writeOperationEnd } from './write-operation-end';
import { writeOperationFirstStep } from './write-operation-first-step';
import { writeOperationStart } from './write-operation-start';
import type { WriteFailure } from './write-step-start';
import { writeStepUndo } from './write-step-undo';
import { writeStepUndone } from './write-step-undone';
import { writeStepWrites } from './write-step-writes';
import { writeUncancelledStepStart } from './write-uncancelled-step-start';

// how many times one run tries a step that no undo can cross before it leaves the operation open
const ONE_WAY_ATTEMPTS = 3;

export interface OperationRunnerDeps<TTrx extends DurableTransaction> {
  readonly withTransaction: <T>(run: (trx: TTrx) => Promise<T>) => Promise<T>;
  readonly definitions: readonly OperationDefinition<JsonValue, TTrx>[];
  readonly changes: ChangeSignal;
  readonly now: () => number;
  readonly ids: OperationIdSource;
  readonly log: DurableLog;
}

export interface OperationRunner<TTrx extends DurableTransaction> {
  readonly start: <TParams extends JsonValue>(
    definition: OperationDefinition<TParams, TTrx>,
    input: OperationInput<TParams>,
  ) => Promise<QueueOutcome>;
  readonly run: (id: string) => Promise<void>;

  // Asks an open operation to stop. The check runs first in the transaction of the write, and false
  // leaves the operation as it is. So does an operation whose final step has started.
  readonly cancel: (id: string, check?: (trx: TTrx) => Promise<boolean>) => Promise<void>;

  readonly recover: () => Promise<void>;
  readonly runDeferred: () => Promise<void>;

  // Ends every active run and returns once each has settled, leaving each operation's stored state
  // as it stands, so the next start's recovery resumes it. A stopped runner starts no run and
  // writes nothing.
  readonly stop: () => Promise<void>;
}

export function createOperationRunner<TTrx extends DurableTransaction>(
  deps: OperationRunnerDeps<TTrx>,
): OperationRunner<TTrx> {
  const definitions = new Map(deps.definitions.map((definition) => [definition.kind, definition]));

  const runs = createActiveRuns();

  // checked again inside, because a transaction can wait for its turn past the stop
  const withTransaction = <T>(work: (trx: TTrx) => Promise<T>): Promise<T> =>
    runs.withRunning(() => deps.withTransaction((trx) => runs.withRunning(() => work(trx))));

  const commit = async (write: (trx: TTrx) => Promise<void>): Promise<void> => {
    await withTransaction(write);

    deps.changes.notify();
  };

  const run = (id: string): Promise<void> => runs.run(id, (signal) => runToEnd(id, signal));

  const runInBackground = async (id: string): Promise<void> => {
    try {
      await run(id);
    } catch (error) {
      deps.log.warning('operation {operationId} stopped: {error}', {
        operationId: id,
        error: getErrorMessage(error),
      });
    }
  };

  const runToEnd = async (id: string, signal: AbortSignal): Promise<void> => {
    const attemptedUndos = new Set<number>();
    const oneWayAttempts = new Map<number, number>();

    for (;;) {
      const operation = await withTransaction((trx) => readOperation(trx, id));

      if (operation === null) {
        return;
      }

      const definition = definitions.get(operation.kind);

      if (definition === undefined || !probeKnownSteps(operation, definition.steps)) {
        logUnknownOperation(deps.log, operation);

        return;
      }

      const finalStep = findFinalStep(operation, definition.steps);
      const move = pickNextMove(operation, collectUndoable(definition.steps), finalStep);

      if (move.kind === 'done') {
        return;
      }

      // an undo picked twice in one run failed the first time; the next run or recovery retries it
      if (move.kind === 'undo-step') {
        if (attemptedUndos.has(move.step.position)) {
          return;
        }

        attemptedUndos.add(move.step.position);
      }

      const isOneWay =
        move.kind === 'run-step' && isOneWayStep(operation, definition.steps, move.step);

      if (!isOneWay) {
        await applyMove(operation, definition, move, signal);

        continue;
      }

      const attempt = (oneWayAttempts.get(move.step.position) ?? 0) + 1;

      oneWayAttempts.set(move.step.position, attempt);

      try {
        await applyMove(operation, definition, move, signal);
      } catch (error) {
        if (runs.isStopped()) {
          throw error;
        }

        logUnsettledStep(deps.log, operation, move.step, error);

        if (attempt >= ONE_WAY_ATTEMPTS) {
          return;
        }
      }
    }
  };

  const applyMove = (
    operation: Operation,
    definition: OperationDefinition<JsonValue, TTrx>,
    move: Exclude<NextMove, { readonly kind: 'done' }>,
    signal: AbortSignal,
  ): Promise<void> =>
    match(move)
      .with({ kind: 'cancel-queued' }, () =>
        endOperation(operation, 'queued', 'cancelled', {
          code: 'cancelled',
          message: 'the operation was cancelled before it started',
        }),
      )
      .with({ kind: 'start' }, () => startOperation(operation, definition, signal))
      .with({ kind: 'begin-cancel' }, () =>
        commit((trx) =>
          moveOperation(trx, {
            id: operation.id,
            from: 'running',
            to: 'running',
            set: {
              ending: 'cancelled',
              error_code: 'cancelled',
              error_message: 'the operation was cancelled',
            },
          }),
        ),
      )
      .with({ kind: 'run-step' }, (found) => runStep(operation, definition, found.step, signal))
      .with({ kind: 'undo-step' }, (found) =>
        undoStep(operation, getRunnableStep(definition, found.step), found.step, signal),
      )
      .with({ kind: 'end' }, (found) =>
        endOperation(operation, 'running', found.state, operation.error),
      )
      .exhaustive();

  // The move to running commits with the first step's start, so no restart finds that step queued
  const startOperation = async (
    operation: Operation,
    definition: OperationDefinition<JsonValue, TTrx>,
    signal: AbortSignal,
  ): Promise<void> => {
    const [first] = operation.steps;

    // checked before anything commits, so a definition that lost a step leaves the operation queued
    const [firstRunnable] = operation.steps.map((step) => getRunnableStep(definition, step));

    const prepared =
      firstRunnable === undefined ? undefined : await prepareStepStart(operation, firstRunnable);

    const writeFailure: WriteFailure = { hasFailed: false };

    try {
      await commit((trx) =>
        writeOperationFirstStep(trx, {
          operation,
          first,
          prepared,
          isAborted: signal.aborted,
          failure: writeFailure,
          now: deps.now(),
        }),
      );
    } catch (error) {
      if (!writeFailure.hasFailed) {
        throw error;
      }

      // the start write rolled back the operation's start with it: start it alone
      await commit((trx) => writeOperationStart(trx, { operation, now: deps.now() }));
      await failStart(operation, first, writeFailure.error, signal);

      return;
    }

    if (first !== undefined && prepared?.kind === 'failed') {
      await failStart(operation, first, prepared.error, signal);
    }
  };

  // the step never started, so it stays queued and only the operation ends
  const failStart = (
    operation: Operation,
    step: OperationStep | undefined,
    cause: unknown,
    signal: AbortSignal,
  ): Promise<void> => {
    invariant(step !== undefined, `operation ${operation.id} failed to start a step it lacks`);

    return commitStepWrites(
      operation,
      step,
      undefined,
      buildStepWrites({ kind: 'start-failed', cause, isAborted: signal.aborted }),
    );
  };

  const runStep = async (
    operation: Operation,
    definition: OperationDefinition<JsonValue, TTrx>,
    step: OperationStep,
    signal: AbortSignal,
  ): Promise<void> => {
    const runnable = getRunnableStep(definition, step);
    const nextStep = operation.steps[step.position + 1];
    const isOneWay = isOneWayStep(operation, definition.steps, step);

    // checked before the effect runs, so a definition that lost the next step stops here
    const next =
      nextStep === undefined
        ? undefined
        : { step: nextStep, runnable: getRunnableStep(definition, nextStep) };

    if (step.state === 'queued') {
      const started = await startStep(operation, runnable, step, signal);

      if (started.kind === 'cancelled') {
        // the cancel request is stored, so the next pass ends the operation with the step queued
        return;
      }

      if (started.kind === 'failed') {
        await commitStepWrites(
          operation,
          step,
          undefined,
          buildStepWrites({
            kind: 'start-failed',
            cause: started.error,
            isAborted: signal.aborted,
          }),
        );

        return;
      }
    }

    const ran = await runEffect(operation, runnable, step, signal);

    if (ran.kind === 'failed') {
      if (isOneWay && !(ran.error instanceof StepUnchangedError)) {
        throw ran.error;
      }

      await commitStepWrites(
        operation,
        step,
        undefined,
        buildStepWrites({ kind: 'effect-failed', cause: ran.error, isAborted: signal.aborted }),
      );

      return;
    }

    await finishStep(operation, { step, output: ran.output, next, isOneWay }, signal);
  };

  // A step's success commits with the next start, or the operation's end after the last step. It
  // commits alone when a cancel is pending or its result or write may be read by the next start.
  const finishStep = async (
    operation: Operation,
    finished: FinishedStep<TTrx>,
    signal: AbortSignal,
  ): Promise<void> => {
    const next = finished.next;

    const isCancelStored = await withTransaction((trx) => probeCancelRequested(trx, operation.id));

    const canMerge =
      finished.output?.write === undefined &&
      finished.output?.result === undefined &&
      !signal.aborted &&
      !isCancelStored;

    if (!canMerge) {
      await commitFinishedStep(operation, finished, signal);

      return;
    }

    const prepared =
      next === undefined ? undefined : await prepareStepStart(operation, next.runnable);

    const failure: WriteFailure = { hasFailed: false };
    const progress: FinishedStepProgress = { hasEnded: false };

    try {
      await commit((trx) =>
        writeFinishedStep(trx, {
          operation,
          step: finished.step,
          output: finished.output,
          writes: buildFinishedWrites(finished.output),
          next: next?.step,
          prepared,
          isAborted: signal.aborted,
          progress,
          failure,
          now: deps.now(),
        }),
      );
    } catch (error) {
      if (!progress.hasEnded) {
        if (finished.isOneWay) {
          throw error;
        }

        await commitStepWrites(
          operation,
          finished.step,
          undefined,
          buildStepWrites({ kind: 'commit-failed', cause: error, isAborted: signal.aborted }),
        );

        return;
      }

      // the later write rolled back this step's end with it: commit the end alone
      await commitFinishedStep(operation, finished, signal);

      if (!failure.hasFailed) {
        // a database error stops the run and leaves the next step queued for the next one
        throw error;
      }

      await failStart(operation, next?.step, failure.error, signal);

      return;
    }

    // the step's end committed with no start: the next step stays queued and the operation fails
    if (next !== undefined && prepared?.kind === 'failed') {
      await failStart(operation, next.step, prepared.error, signal);
    }
  };

  const commitFinishedStep = async (
    operation: Operation,
    finished: FinishedStep<TTrx>,
    signal: AbortSignal,
  ): Promise<void> => {
    try {
      await commitStepWrites(
        operation,
        finished.step,
        finished.output,
        buildFinishedWrites(finished.output),
      );
    } catch (error) {
      if (finished.isOneWay) {
        throw error;
      }

      await commitStepWrites(
        operation,
        finished.step,
        undefined,
        buildStepWrites({ kind: 'commit-failed', cause: error, isAborted: signal.aborted }),
      );
    }
  };

  // only an error from the start or its write fails the step: a busy database propagates and
  // leaves the step queued for the next run
  const startStep = async (
    operation: Operation,
    runnable: RunnableStep<TTrx>,
    step: OperationStep,
    signal: AbortSignal,
  ): Promise<
    | { readonly kind: 'started' }
    | { readonly kind: 'cancelled' }
    | { readonly kind: 'failed'; readonly error: unknown }
  > => {
    const prepared = await prepareStepStart(operation, runnable);

    if (prepared.kind === 'failed') {
      return prepared;
    }

    if (signal.aborted) {
      return { kind: 'cancelled' };
    }

    const writeFailure: WriteFailure = { hasFailed: false };

    try {
      const isStarted = await withTransaction((trx) =>
        writeUncancelledStepStart(trx, {
          operation,
          step,
          write: prepared.write,
          failure: writeFailure,
          now: deps.now(),
        }),
      );

      deps.changes.notify();

      return { kind: isStarted ? 'started' : 'cancelled' };
    } catch (error) {
      if (writeFailure.hasFailed) {
        return { kind: 'failed', error: writeFailure.error };
      }

      throw error;
    }
  };

  const runEffect = (
    operation: Operation,
    runnable: RunnableStep<TTrx>,
    step: OperationStep,
    signal: AbortSignal,
  ): Promise<StepEffect<TTrx>> =>
    runStepEffect(
      { operation, runnable, step, signal },
      {
        withRunning: runs.withRunning,
        writeUndo: (record) =>
          commit((trx) =>
            writeStepUndo(trx, { operationId: operation.id, position: step.position, record }),
          ),
      },
    );

  const commitStepWrites = (
    operation: Operation,
    step: OperationStep,
    output: StepOutput<TTrx> | undefined,
    writes: readonly StepWrite[],
  ): Promise<void> =>
    commit((trx) => writeStepWrites(trx, { operation, step, output, writes, now: deps.now() }));

  const undoStep = async (
    operation: Operation,
    runnable: RunnableStep<TTrx>,
    step: OperationStep,
    signal: AbortSignal,
  ): Promise<void> => {
    const undo = runnable.undo;

    invariant(undo !== null, `step ${step.name} has no undo`);

    try {
      await runs.withRunning(() =>
        undo({
          operationId: operation.id,
          targetId: operation.targetId,
          params: operation.params,
          signal,
          undoRecord: step.undoRecord,
        }),
      );
    } catch (error) {
      if (runs.isStopped()) {
        return;
      }

      deps.log.warning('the undo of step {step} of operation {operationId} failed: {error}', {
        step: step.name,
        operationId: operation.id,
        error: getErrorMessage(error),
      });

      return;
    }

    await commit((trx) =>
      writeStepUndone(trx, { operationId: operation.id, position: step.position, at: deps.now() }),
    );
  };

  const endOperation = (
    operation: Operation,
    from: 'queued' | 'running',
    to: 'succeeded' | 'failed' | 'cancelled',
    error: OperationError | null,
  ): Promise<void> =>
    commit((trx) => writeOperationEnd(trx, { operation, from, to, error, now: deps.now() }));

  return {
    start: async (definition, input) => {
      invariant(
        definitions.get(definition.kind) === definition,
        `operation ${definition.kind} is not one of the runner's definitions`,
      );

      const outcome = await withTransaction((trx) =>
        queueOperation(trx, definition, { ...input, now: deps.now() }, deps.ids),
      );

      deps.changes.notify();

      if (outcome.kind === 'queued') {
        ignoreRejection(runInBackground(outcome.operationId), 'runInBackground logs the failure');
      }

      return outcome;
    },
    run,
    cancel: async (id, check) => {
      const isAsked = await withTransaction((trx) =>
        writeAllowedCancel(trx, { id, definitions, check }),
      );

      if (isAsked) {
        deps.changes.notify();
        runs.abort(id);
      }
    },
    recover: () => recoverOperations({ ...deps, withTransaction, definitions }, run),
    runDeferred: () => runDeferredOperations({ ...deps, withTransaction, definitions }, run),
    stop: runs.stop,
  };
}
