import { getErrorMessage } from '@impz/shared';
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
import { createChildRuns } from './create-child-runs';
import { createParking } from './create-parking';
import { createStarter } from './create-starter';
import { createStepEffects } from './create-step-effects';
import { decideRecovery } from './decide-recovery';
import type { OperationDefinition, RunnableStep, StepOutput } from './define-operation';
import { getRunnableStep } from './get-runnable-step';
import { moveOperation } from './move-operation';
import { pickNextMove } from './pick-next-move';
import type { NextMove } from './pick-next-move';
import { prepareStepStart } from './prepare-step-start';
import { probeCancelRequested } from './probe-cancel-requested';
import type { OperationInput, QueueOutcome } from './queue-operation';
import { readOperation } from './read-operation';
import type { Operation, OperationError, OperationStep } from './read-operation';
import { recoverOperation, recoverOperations, runDeferredOperations } from './recover-operations';
import { runUndo } from './run-undo';
import { startStep } from './start-step';
import type { OperationGuard, OperationIdSource, ParkedOperation } from './types';
import { writeAllowedCancel } from './write-allowed-cancel';
import { writeFailedFinalStep } from './write-failed-final-step';
import { writeFinishedStep } from './write-finished-step';
import type { FinishedStepProgress } from './write-finished-step';
import { commitSuccess, writeOperationEnd } from './write-operation-end';
import { writeOperationFirstStep } from './write-operation-first-step';
import { writeOperationStart } from './write-operation-start';
import type { WriteFailure } from './write-step-start';
import { writeStepUndo } from './write-step-undo';
import { writeStepWrites } from './write-step-writes';

export interface OperationRunnerDeps<TTrx extends DurableTransaction> {
  readonly withTransaction: <T>(run: (trx: TTrx) => Promise<T>) => Promise<T>;
  readonly definitions: readonly OperationDefinition<JsonValue, TTrx>[];
  readonly changes: ChangeSignal;
  readonly now: () => number;
  readonly ids: OperationIdSource;
  readonly pause: (delayMs: number) => Promise<void>;
  readonly log: DurableLog;
}

export interface OperationRunner<TTrx extends DurableTransaction> {
  readonly start: <TParams extends JsonValue>(
    definition: OperationDefinition<TParams, TTrx>,
    input: OperationInput<TParams>,
    check?: (trx: TTrx) => Promise<void>,
  ) => Promise<QueueOutcome>;
  readonly run: (id: string, guard?: OperationGuard) => Promise<void>;

  // Asks an open operation to stop. The check runs first in the transaction of the write, and false
  // leaves the operation as it is.
  readonly cancel: (
    id: string,
    check?: (trx: TTrx) => Promise<boolean>,
  ) => Promise<void | 'TOO_LATE'>;
  readonly readParked: (id: string) => { readonly why: string } | null;
  readonly listParked: () => readonly ParkedOperation[];
  readonly failParked: (
    ids: readonly string[],
    write: (trx: TTrx, at: number) => Promise<void>,
  ) => Promise<void>;
  readonly recover: () => Promise<void>;
  readonly takeDeferred: (operation: Operation, blocker?: string) => void;
  readonly runDeferred: () => Promise<void>;

  // Ends every active run and returns once each has settled, leaving each operation's stored state
  // as it stands, so the next start's recovery resumes it. A stopped runner starts no run and
  // writes nothing.
  readonly stop: () => Promise<void>;
}

interface NextStep<TTrx> {
  readonly step: OperationStep;
  readonly runnable: RunnableStep<TTrx>;
}

interface FinishedStep<TTrx> {
  readonly step: OperationStep;
  readonly output: StepOutput<TTrx> | undefined;
  readonly next: NextStep<TTrx> | undefined;
}

export function createOperationRunner<TTrx extends DurableTransaction>(
  deps: OperationRunnerDeps<TTrx>,
): OperationRunner<TTrx> {
  const definitions = new Map(deps.definitions.map((definition) => [definition.kind, definition]));

  const runs = createActiveRuns();

  const interrupted = new Set<string>();
  const deferred = new Map<string, () => Promise<void>>();

  const parking = createParking(deps.log, deps.changes, definitions);

  // checked again inside, because a transaction can wait for its turn past the stop
  const withTransaction = <T>(work: (trx: TTrx) => Promise<T>): Promise<T> =>
    runs.withRunning(() => deps.withTransaction((trx) => runs.withRunning(() => work(trx))));

  const children = createChildRuns({ withTransaction, runs, park: parking.parkWaiting });

  const recovery = {
    ...deps,
    ...parking,
    ...children,
    withTransaction,
    definitions,
    deferred,
    interrupted,
  };

  const effects = createStepEffects<TTrx>();

  const commit = async (write: (trx: TTrx) => Promise<void>): Promise<void> => {
    await withTransaction(write);

    deps.changes.notify();
  };

  const run: OperationRunner<TTrx>['run'] = (id, guard) =>
    runs.run(id, (signal) =>
      parking.runGuarded(
        { id, guard },
        () => runToEnd(id, signal),
        () => withTransaction((trx) => readOperation(trx, id)),
        interrupted,
      ),
    );

  const runToEnd = async (id: string, signal: AbortSignal): Promise<void> => {
    let failures = 0;

    parking.resume(id);

    for (;;) {
      const operation = await children.readReady(id);

      if (operation === null) {
        if (parking.readParked(id) === null) {
          effects.forget(id);
        }

        return;
      }

      const definition = definitions.get(operation.kind);
      const why = decideRecovery(operation, definition);

      if (why !== null) {
        parking.park(operation, why);

        return;
      }

      invariant(definition !== undefined);

      if (interrupted.has(id)) {
        await recoverOperation(recovery, operation, definition.steps);

        continue;
      }

      const move = pickNextMove(operation, collectUndoable(definition.steps));

      if (move.kind === 'done') {
        return;
      }

      try {
        await applyMove(operation, definition, move, signal);

        if (parking.readParked(id) !== null) {
          return;
        }

        effects.forget(id);

        failures = 0;
      } catch (error) {
        if (runs.isStopped()) {
          return;
        }

        if (
          move.kind !== 'undo-step' &&
          !(move.kind === 'run-step' && getRunnableStep(definition, move.step).kind !== 'plain')
        ) {
          throw error;
        }

        failures += 1;

        if (failures === 3) {
          parking.park(operation, `${move.step.name}: ${getErrorMessage(error)}`, true);

          return;
        }

        await deps.pause(1000);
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
        runUndo(
          {
            operation,
            runnable: getRunnableStep(definition, found.step),
            step: found.step,
            signal,
          },
          { runs, commit, now: deps.now, readReady: children.readReady },
        ),
      )
      .with({ kind: 'end' }, (found) =>
        found.state === 'succeeded' && definition.prepareSuccess !== undefined
          ? commitSuccess(operation, definition.prepareSuccess, commit, deps.now)
          : endOperation(operation, 'running', found.state, operation.error),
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

    // checked before the effect runs, so a definition that lost the next step stops here
    const next =
      nextStep === undefined
        ? undefined
        : { step: nextStep, runnable: getRunnableStep(definition, nextStep) };

    if (step.state === 'queued') {
      const started = await startStep(
        { withTransaction, changes: deps.changes, now: deps.now },
        { operation, runnable, step, signal },
      );

      if (started.kind === 'cancelled') {
        // the cancel request is stored, so the next pass ends the operation with the step queued
        return;
      }

      if (started.kind === 'failed') {
        if (runnable.kind === 'after') {
          throw started.error;
        }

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

    const ran = await effects.run(
      { operation, runnable, step, signal },
      {
        withRunning: runs.withRunning,
        writeUndo: (record) =>
          commit((trx) =>
            writeStepUndo(trx, { operationId: operation.id, position: step.position, record }),
          ),
      },
    );

    if ((await children.readReady(operation.id)) === null) {
      return;
    }

    if (ran.kind === 'failed') {
      if (runnable.kind !== 'plain') {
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

    const output = ran.output;

    if (output?.kind === 'unsettled') {
      throw new Error(output.why);
    }

    if (output?.kind === 'unchanged') {
      await commitStepWrites(
        operation,
        step,
        undefined,
        buildStepWrites({ kind: 'effect-failed', cause: new Error(output.why), isAborted: false }),
      );

      return;
    }

    if (output?.kind === 'failed') {
      await commit((trx) =>
        writeFailedFinalStep(trx, { operation, step, output, now: deps.now() }),
      );

      return;
    }

    if (runnable.kind !== 'plain') {
      await commitStepWrites(operation, step, output, buildFinishedWrites(output));

      return;
    }

    await finishStep(operation, { step, output, next }, signal);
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
      next?.runnable.kind !== 'final' &&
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
      await commitStepWrites(
        operation,
        finished.step,
        undefined,
        buildStepWrites({ kind: 'commit-failed', cause: error, isAborted: signal.aborted }),
      );
    }
  };

  const commitStepWrites = (
    operation: Operation,
    step: OperationStep,
    output: StepOutput<TTrx> | undefined,
    writes: readonly StepWrite[],
  ): Promise<void> =>
    commit((trx) => writeStepWrites(trx, { operation, step, output, writes, now: deps.now() }));

  const endOperation = (
    operation: Operation,
    from: 'queued' | 'running',
    to: 'succeeded' | 'failed' | 'cancelled',
    error: OperationError | null,
  ): Promise<void> =>
    commit((trx) => writeOperationEnd(trx, { operation, from, to, error, now: deps.now() }));

  return {
    start: createStarter({ ...deps, definitions, withTransaction, run, guard: parking.guard }),
    run,
    readParked: parking.readParked,
    listParked: parking.listParked,
    failParked: async (ids, write) => {
      await withTransaction(async (trx) => {
        const at = deps.now();

        await write(trx, at);

        await parking.writeFailures(trx, ids, at, runs);
      });

      for (const id of ids) {
        interrupted.delete(id);
        deferred.delete(id);
        effects.forget(id);
        parking.resume(id);
      }
    },
    cancel: async (id, check) => {
      const isAsked = await withTransaction((trx) =>
        writeAllowedCancel(trx, { id, check, definitions }),
      );

      if (isAsked === true) {
        deps.changes.notify();
        runs.abort(id);
      }

      return isAsked === 'TOO_LATE' ? isAsked : undefined;
    },
    recover: () => recoverOperations(recovery, run),
    takeDeferred: (operation, blocker) => {
      if (!deferred.delete(operation.id)) {
        return;
      }

      if (blocker === undefined) {
        parking.guard(operation);
      } else {
        parking.parkWaiting(operation, blocker, false);
      }
    },
    runDeferred: () => runDeferredOperations(deferred, deps.log),
    stop: runs.stop,
  };
}
