import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import type { DurableTransaction } from '../durable-tables';
import type { JsonValue } from '../json-value';
import { buildStepWrites } from './build-step-writes';
import type { StepWrite } from './build-step-writes';
import type { ChangeSignal } from './create-change-signal';
import type { OperationDefinition, RunnableStep, StepOutput } from './define-operation';
import { moveOperation } from './move-operation';
import { pickNextMove } from './pick-next-move';
import type { NextMove } from './pick-next-move';
import { prepareStepStart } from './prepare-step-start';
import { queueOperation } from './queue-operation';
import type { OperationInput, QueueOutcome } from './queue-operation';
import { readCancelRequested } from './read-cancel-requested';
import { readOperation } from './read-operation';
import type { Operation, OperationError, OperationStep } from './read-operation';
import { recoverOperations } from './recover-operations';
import { writeCancelRequest } from './write-cancel-request';
import { writeOperationEnd } from './write-operation-end';
import { writeOperationStart } from './write-operation-start';
import { writeStepStart } from './write-step-start';
import type { WriteFailure } from './write-step-start';
import { writeStepUndo } from './write-step-undo';
import { writeStepUndone } from './write-step-undone';
import { writeStepWrites } from './write-step-writes';

export interface DurableLog {
  readonly warning: (message: string, properties: Readonly<Record<string, unknown>>) => void;
}

export interface OperationRunnerDeps<TTrx extends DurableTransaction> {
  readonly withTransaction: <T>(run: (trx: TTrx) => Promise<T>) => Promise<T>;
  readonly definitions: readonly OperationDefinition<JsonValue, TTrx>[];
  readonly changes: ChangeSignal;
  readonly now: () => number;
  readonly log: DurableLog;
}

export interface OperationRunner<TTrx extends DurableTransaction> {
  readonly start: <TParams extends JsonValue>(
    definition: OperationDefinition<TParams, TTrx>,
    input: OperationInput<TParams>,
  ) => Promise<QueueOutcome>;
  readonly run: (id: string) => Promise<void>;
  readonly cancel: (id: string) => Promise<void>;
  readonly recover: () => Promise<void>;
}

interface ActiveRun {
  readonly promise: Promise<void>;
  readonly controller: AbortController;
}

interface FinishedStep<TTrx> {
  readonly step: OperationStep;
  readonly output: StepOutput<TTrx> | undefined;
}

export function createOperationRunner<TTrx extends DurableTransaction>(
  deps: OperationRunnerDeps<TTrx>,
): OperationRunner<TTrx> {
  const definitions = new Map(deps.definitions.map((definition) => [definition.kind, definition]));
  const active = new Map<string, ActiveRun>();

  const commit = async (write: (trx: TTrx) => Promise<void>): Promise<void> => {
    await deps.withTransaction(write);

    deps.changes.notify();
  };

  const run = (id: string): Promise<void> => {
    const current = active.get(id);

    if (current !== undefined) {
      return current.promise;
    }

    const controller = new AbortController();

    const promise = runAndRelease(id, controller.signal);

    active.set(id, { promise, controller });

    return promise;
  };

  const runAndRelease = async (id: string, signal: AbortSignal): Promise<void> => {
    try {
      await runToEnd(id, signal);
    } finally {
      active.delete(id);
    }
  };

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

    for (;;) {
      const operation = await deps.withTransaction((trx) => readOperation(trx, id));

      if (operation === null) {
        return;
      }

      const definition = definitions.get(operation.kind);

      if (definition === undefined) {
        await endUnknownKind(operation);

        return;
      }

      const move = pickNextMove(operation, collectUndoable(definition.steps));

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

      await applyMove(operation, definition, move, signal);
    }
  };

  const endUnknownKind = async (operation: Operation): Promise<void> => {
    if (operation.state !== 'queued' && operation.state !== 'running') {
      return;
    }

    const error = {
      code: 'unknown_kind',
      message: `no operation of kind ${operation.kind} is defined`,
    };

    const from = operation.state;

    await commit((trx) =>
      writeOperationEnd(trx, { operation, from, to: 'failed', error, now: deps.now() }),
    );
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
        undoStep(operation, getRunnableStep(definition, found.step), found.step),
      )
      .with({ kind: 'end' }, (found) =>
        endOperation(operation, 'running', found.state, operation.error),
      )
      .exhaustive();

  // The operation's move to running shares a commit with its first step's start, so a restart
  // never finds a running operation whose first step is still queued.
  const startOperation = async (
    operation: Operation,
    definition: OperationDefinition<JsonValue, TTrx>,
    signal: AbortSignal,
  ): Promise<void> => {
    const [first] = operation.steps;
    const firstRunnable = first === undefined ? undefined : definition.steps[first.position];

    const prepared =
      first === undefined || firstRunnable === undefined
        ? undefined
        : await prepareStepStart(operation, firstRunnable);

    const writeFailure: WriteFailure = { hasFailed: false };

    try {
      await commit(async (trx) => {
        await writeOperationStart(trx, { operation, now: deps.now() });

        if (
          first !== undefined &&
          prepared?.kind === 'ready' &&
          !signal.aborted &&
          !(await readCancelRequested(trx, operation.id))
        ) {
          await writeStepStart(trx, {
            operation,
            step: first,
            write: prepared.write,
            failure: writeFailure,
            now: deps.now(),
          });
        }
      });
    } catch (error) {
      if (!writeFailure.hasFailed) {
        throw error;
      }

      // the start write rolled back the operation's start with it: start it alone
      await commitOperationStart(operation);
      await failStart(operation, first, writeFailure.error, signal);

      return;
    }

    if (first !== undefined && prepared?.kind === 'failed') {
      await failStart(operation, first, prepared.error, signal);
    }
  };

  const commitOperationStart = (operation: Operation): Promise<void> =>
    commit((trx) => writeOperationStart(trx, { operation, now: deps.now() }));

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
      await commitStepWrites(
        operation,
        step,
        undefined,
        buildStepWrites({ kind: 'effect-failed', cause: ran.error, isAborted: signal.aborted }),
      );

      return;
    }

    await finishStep(operation, definition, { step, output: ran.output }, signal);
  };

  // A step's success commits with the start of the next step, or with the end of the operation
  // after the last one. Neither rides along when a cancel is pending: the step's end commits
  // alone, and the next pass cancels the operation.
  const finishStep = async (
    operation: Operation,
    definition: OperationDefinition<JsonValue, TTrx>,
    finished: FinishedStep<TTrx>,
    signal: AbortSignal,
  ): Promise<void> => {
    const step = finished.step;
    const output = finished.output;

    const writes = buildStepWrites({
      kind: 'effect-ran',
      hasWrite: output?.write !== undefined,
      result: output?.result,
    });

    const next = operation.steps[step.position + 1];
    const nextRunnable = next === undefined ? undefined : definition.steps[next.position];

    const prepared =
      next === undefined || nextRunnable === undefined || signal.aborted
        ? undefined
        : await prepareStepStart(operation, nextRunnable);

    const isLast = next === undefined;
    const writeFailure: WriteFailure = { hasFailed: false };

    try {
      await commit(async (trx) => {
        await writeStepWrites(trx, { operation, step, output, writes, now: deps.now() });

        const isCancelPending = await readCancelRequested(trx, operation.id);

        if (signal.aborted || isCancelPending) {
          return;
        }

        if (isLast) {
          await writeOperationEnd(trx, {
            operation,
            from: 'running',
            to: 'succeeded',
            error: null,
            now: deps.now(),
          });
        } else if (prepared?.kind === 'ready') {
          await writeStepStart(trx, {
            operation,
            step: next,
            write: prepared.write,
            failure: writeFailure,
            now: deps.now(),
          });
        }
      });
    } catch (error) {
      if (!writeFailure.hasFailed) {
        await commitStepWrites(
          operation,
          step,
          undefined,
          buildStepWrites({ kind: 'commit-failed', cause: error, isAborted: signal.aborted }),
        );

        return;
      }

      // the next step's write rolled back this step's end with it: commit the end alone
      try {
        await commitStepWrites(operation, step, output, writes);
      } catch (endError) {
        await commitStepWrites(
          operation,
          step,
          undefined,
          buildStepWrites({ kind: 'commit-failed', cause: endError, isAborted: signal.aborted }),
        );

        return;
      }

      await failStart(operation, next, writeFailure.error, signal);

      return;
    }

    // the step's end committed with no start: the next step stays queued and the operation fails
    if (prepared?.kind === 'failed') {
      await failStart(operation, next, prepared.error, signal);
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
      await commit((trx) =>
        writeStepStart(trx, {
          operation,
          step,
          write: prepared.write,
          failure: writeFailure,
          now: deps.now(),
        }),
      );

      return { kind: 'started' };
    } catch (error) {
      if (writeFailure.hasFailed) {
        return { kind: 'failed', error: writeFailure.error };
      }

      throw error;
    }
  };

  const runEffect = async (
    operation: Operation,
    runnable: RunnableStep<TTrx>,
    step: OperationStep,
    signal: AbortSignal,
  ): Promise<
    | { readonly kind: 'ran'; readonly output: StepOutput<TTrx> | undefined }
    | { readonly kind: 'failed'; readonly error: unknown }
  > => {
    try {
      const output = await runnable.run({
        operationId: operation.id,
        targetId: operation.targetId,
        params: operation.params,
        signal,
        undoRecord: step.undoRecord,
        writeUndo: (record) =>
          commit((trx) =>
            writeStepUndo(trx, { operationId: operation.id, position: step.position, record }),
          ),
      });

      return { kind: 'ran', output };
    } catch (error) {
      return { kind: 'failed', error };
    }
  };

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
  ): Promise<void> => {
    invariant(runnable.undo !== null, `step ${step.name} has no undo`);

    try {
      await runnable.undo({
        operationId: operation.id,
        targetId: operation.targetId,
        params: operation.params,
        undoRecord: step.undoRecord,
      });
    } catch (error) {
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

      const outcome = await deps.withTransaction((trx) =>
        queueOperation(trx, definition, { ...input, now: deps.now() }),
      );

      deps.changes.notify();

      if (outcome.kind === 'queued') {
        void runInBackground(outcome.operationId);
      }

      return outcome;
    },
    run,
    cancel: async (id) => {
      await commit(async (trx) => {
        await writeCancelRequest(trx, id);
      });

      active.get(id)?.controller.abort();
    },
    recover: () => recoverOperations({ ...deps, definitions }, run),
  };
}

function collectUndoable<TTrx>(steps: readonly RunnableStep<TTrx>[]): ReadonlySet<string> {
  return new Set(steps.filter((step) => step.undo !== null).map((step) => step.name));
}

function getRunnableStep<TTrx>(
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
