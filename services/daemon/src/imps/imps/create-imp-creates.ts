import type { PrincipalId } from '@impz/api';
import { queueOperation, readOpenOperations, readOperation, readRetryOutcome } from '@impz/durable';
import type { Operation, OperationIdSource, OperationRunner } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { buildChildBoot } from '../../core/life/boot/build-child-boot';
import { GROW_KIND } from '../../core/life/grow/create-grow-operation';
import type { createGrowOperation } from '../../core/life/grow/create-grow-operation';
import { RESTART_KIND } from '../../core/life/restart/create-restart-operation';
import type { createRestartOperation } from '../../core/life/restart/create-restart-operation';
import { buildRestoreCalls } from '../../core/life/restore/build-restore-calls';
import { RESTORE_KIND } from '../../core/life/restore/create-restore-operation';
import type { createRestoreOperation } from '../../core/life/restore/create-restore-operation';
import { parseStopToken } from '../../core/life/stop/create-stored-stops';
import { prepareStop } from '../../core/life/stop/prepare-stop';
import type { StopPart } from '../../core/life/stop/types';
import { buildRecoveryTurn } from '../../core/turns/build-recovery-turn';
import type { ImpTurns } from '../../core/turns/create-imp-turns';
import { toHeldRecord } from '../../core/turns/to-held-record';
import type { HeldRecord } from '../../core/turns/types';
import { formatRetryKey } from '../../platform/caller/format-retry-key';
import type { CheckpointRecord } from '../../platform/db/checkpoint-record';
import { formatOperationPrincipal } from '../../platform/db/format-operation-principal';
import type { ImpRecord } from '../../platform/db/list-imps';
import { readImpById, readMemoryForkPendingIds } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { REMOVE_KIND } from '../../platform/db/read-open-removals';
import { requireLiveCaller } from '../../platform/db/require-live-caller';
import { withImpSavepoint, withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildStoppingError } from '../../platform/errors/build-not-found-error';
import { buildRetryConflictError } from '../../platform/errors/build-retry-conflict-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildKeyedMutex } from '../../platform/process/keyed-mutex';
import { FORK_KIND, ForkParamsSchema } from '../../vm/runtime/fork-params';
import { FORCED_SLEEP_KIND, ForcedSleepParamsSchema } from '../../vm/runtime/sleep-params';
import { createCreateSteps } from './create-create-steps';
import type { HeldCreate } from './create-create-steps';
import { CREATE_KIND } from './create-operation';
import type { CreateOperation, CreateParams, CreateSteps } from './create-operation';
import type { ImpContext } from './imp-context';
import type { ImpVmOps } from './imp-vm-ops';
import { prepareNewImp } from './prepare-new-imp';
import type { CreateImpInput } from './prepare-new-imp';

interface CreateRequest {
  // the create as the caller asked for it, which a retry must match
  readonly params: CreateParams;
  readonly principal: PrincipalId;
  readonly retryKey: string | null;

  // reads what the create needs, such as its image; a retry skips it
  readonly readInput: () => Promise<CreateImpInput>;
}

interface StartedCreate {
  readonly operationId: string;

  // whether the retry key named an earlier create, which this call returns
  readonly isRetry: boolean;
}

export interface ImpCreates {
  readonly startGrow: (
    imp: HeldRecord,
    targetBytes: number,
    caller: ImpTarget['caller'],
  ) => Promise<ImpRecord>;
  readonly startRestart: (imp: HeldRecord, action: 'restart' | 'snapshot') => Promise<void>;
  readonly startRestore: (
    imp: HeldRecord,
    checkpoint: CheckpointRecord,
    caller: ImpTarget['caller'],
  ) => Promise<ImpRecord>;

  // Returns once the imp's row and the operation are stored, and goes on with the work
  readonly startCreate: (request: Readonly<CreateRequest>) => Promise<StartedCreate>;

  // Goes on with each create that a restart cut. It returns once each holds its imp's turn.
  readonly resumeCreates: () => Promise<void>;
  readonly retryParked: (signal: AbortSignal) => Promise<number>;
  readonly steps: CreateSteps;
}

export interface ImpCreateOperations {
  readonly definition: CreateOperation;
  readonly grows: ReturnType<typeof createGrowOperation>;
  readonly restarts: ReturnType<typeof createRestartOperation>;
  readonly restores: ReturnType<typeof createRestoreOperation>;
  readonly canUndoCaptureStage: (operation: Operation | null) => boolean;
  readonly ids: OperationIdSource;
  readonly findRunner: () => OperationRunner<ImpTransaction>;
}

interface ImpCreateParts {
  readonly fitHost: (imp: HeldRecord) => Promise<boolean | 'skipped'>;
  readonly snapshot: (imp: HeldRecord, operationId: string) => Promise<void>;
  readonly registered: readonly StopPart[];
  readonly writeForkFailure: (source: HeldRecord, error: unknown) => Promise<void>;
  readonly resumeRemoval: (imp: HeldRecord, id: string) => Promise<void>;
  readonly removeFailedFork: (imp: HeldRecord) => Promise<void>;
  readonly context: ImpContext;
  readonly turns: ImpTurns;
  readonly ops: ImpVmOps;
  readonly operations: ImpCreateOperations;
}

export function createImpCreates(parts: Readonly<ImpCreateParts>): ImpCreates {
  const context = parts.context;
  const turns = parts.turns;
  const operations = parts.operations;

  const prepareRestart = async (imp: HeldRecord) => {
    const finish = await prepareStop(imp, parts.registered, { to: 'stopped', how: 'restart' });

    invariant(finish !== null);

    return (trx: ImpTransaction) => finish((write) => withImpSavepoint(trx, write));
  };

  const growCalls = {
    ids: operations.ids,
    findRunner: operations.findRunner,
    db: context.db,
    disk: context.disk,
    fitGuest: parts.ops.fitGuest,
    fitHost: parts.fitHost,
    waitForWriter: context.waitForWriter,
  };

  const restoreCalls = buildRestoreCalls(context, parts.ops, prepareRestart);
  const resumedRestore = { ...restoreCalls, ...buildChildBoot(context, parts.ops, true) };

  const restartCalls = (recovering: boolean) => ({
    ...buildChildBoot(context, parts.ops, recovering),
    db: context.db,
    snapshot: parts.snapshot,
    prepareRestart,
    halt: parts.ops.observeStop,
    rememberStartup: context.faults.rememberStartup,
    hasStrays: (imp: HeldRecord) => {
      const adopted = context.adoptedHandles.get(imp.id);

      return adopted?.vmId === imp.vmId && adopted?.hasLiveStrays === true;
    },
  });

  const runRestart = async (
    imp: HeldRecord,
    id: string,
    guard?: Parameters<OperationRunner<ImpTransaction>['run']>[1],
  ) => {
    const recovering = guard === undefined;

    await operations.restarts.runHeld({ imp, calls: restartCalls(recovering), recovering }, id, {
      run: (operationId) => operations.findRunner().run(operationId, guard),
    });

    if (!context.listParked().some((entry) => entry.id === id)) {
      context.faults.forgetEnd(imp.id);
    }
  };

  const runRestore = async (imp: HeldRecord, id: string) => {
    await operations.restores.runHeld(imp, id, resumedRestore, operations.findRunner());

    if (context.faults.findEnd(imp.id) !== undefined) {
      const work = await readOperation(context.db, id);

      if (work !== null && work.endedAt !== null) {
        context.faults.forgetEnd(imp.id);
      }
    }
  };

  // two calls with one key at once would both find it free
  const retries = buildKeyedMutex();

  // The create runs whole under its imp's turn, and its steps find the turn here
  const held = new Map<string, HeldCreate>();

  const runHeld = async (
    imp: HeldRecord,
    operationId: string,
    run: Pick<HeldCreate, 'startedAtMs' | 'isResumed'>,
  ): Promise<void> => {
    held.set(imp.id, { ...run, imp, hasDisk: false, isDiskBroken: false, timing: {} });

    try {
      await operations.findRunner().run(operationId);
    } finally {
      held.delete(imp.id);
    }
  };

  const resume = new Map<string, (imp: HeldRecord, id: string) => Promise<void>>([
    [GROW_KIND, (imp, id) => operations.grows.runHeld(imp, id, growCalls)],
    [REMOVE_KIND, parts.resumeRemoval],
    [RESTART_KIND, runRestart],
    [RESTORE_KIND, runRestore],
    [
      CREATE_KIND,
      (imp, id) => runHeld(imp, id, { startedAtMs: performance.now(), isResumed: true }),
    ],
  ]);

  const resumeWork = (kind: string, id: string, imp?: HeldRecord) => {
    const recover = resume.get(kind);

    return imp && recover ? recover(imp, id) : operations.findRunner().run(id);
  };

  const retrying = new Set<string>();

  const retryCleanup = async (id: string, signal: AbortSignal): Promise<void> => {
    try {
      await turns.tryWithImp(id, async (imp) => {
        if (imp?.state !== 'creating' || signal.aborted) {
          return;
        }

        const open = await readOpenOperations(context.db);

        if (!open.some((operation) => operation.targetId === id)) {
          await parts.removeFailedFork(imp);
        }
      });
    } catch (error) {
      logStopped(id, error);
    }
  };

  const runRetry = async (
    entry: ReturnType<ImpContext['listParked']>[number],
    signal: AbortSignal,
  ): Promise<void> => {
    const retry = async (index: number, heldImp?: HeldRecord): Promise<void> => {
      const id = entry.impIds[index];

      if (
        signal.aborted ||
        !context.listParked().some((item) => item.id === entry.id && item.canRetry)
      ) {
        return;
      }

      if (id === undefined) {
        await resumeWork(entry.kind, entry.id, heldImp);

        return;
      }

      // the owner of a parked stop may have ended its claim since, and then anyone may finish the stop
      const stored = await readImpById(context.db, id);

      const isClaimed = stored?.claim !== undefined;
      const token = isClaimed ? parseStopToken(entry.kind, entry.params) : undefined;

      await turns.tryWithImp(
        id,
        async (imp) => {
          const ignoresUses = [REMOVE_KIND, RESTART_KIND, GROW_KIND].includes(entry.kind);

          if (context.tracker.count(id) > 0 && !ignoresUses) {
            const child = await readOperation(context.db, entry.id);

            // A watchdog stop ends the hung VM's uses. Its capture must be able to finish first.
            const parentID = child?.parentId ?? null;
            const parent = parentID === null ? null : await readOperation(context.db, parentID);
            const isWatchdogChild = parent?.kind === RESTART_KIND && parent.targetId === id;

            if (!isWatchdogChild && !operations.canUndoCaptureStage(child)) {
              return;
            }
          }

          await retry(index + 1, heldImp ?? imp);

          const parked = context.listParked().some((item) => item.impIds.includes(id));

          if (entry.kind === REMOVE_KIND || !imp || parked) {
            return;
          }

          if (entry.kind === FORCED_SLEEP_KIND) {
            const fresh = await readImpById(context.db, id);

            if (fresh?.state === 'sleeping') {
              const params = ForcedSleepParamsSchema.parse(entry.params);

              context.tracker.endVm(id, params.vmId);
              context.inners.forget(id);
            }
          }

          if (entry.kind === FORK_KIND) {
            const ended = await readOperation(context.db, entry.id);

            if (ended?.state !== 'failed' && ended?.state !== 'cancelled') {
              return;
            }

            const fresh = await readImpById(context.db, id);

            if (fresh === undefined) {
              return;
            }

            const current = toHeldRecord(imp, fresh);

            if (id === entry.targetId && current.state === 'creating') {
              await parts.removeFailedFork(current);

              return;
            }

            const params = ForkParamsSchema.parse(entry.params);

            if (
              id === params.impId &&
              current.vmId === params.vmId &&
              current.state === 'running'
            ) {
              await parts.writeForkFailure(current, ended.error?.message ?? 'the fork failed');
            }
          }

          const row = await readImpById(context.db, id);

          if (
            row?.state === 'error' &&
            row.vmId !== null &&
            context.vms.probeVmGone(id, row.vmId)
          ) {
            await parts.ops.updateState(toHeldRecord(imp, row), {
              kind: 'survivor-exited',
              vmID: row.vmId,
            });
          }
        },
        { retryId: entry.id, ...buildRecoveryTurn(entry.kind, entry.id, token) },
      );
    };

    try {
      await retry(0);
    } catch (error) {
      getImpdLogger('imps').warning('retry of operation {operationId} failed: {error}', {
        operationId: entry.id,
        error: getErrorMessage(error),
      });
    } finally {
      retrying.delete(entry.id);
    }
  };

  const queueCreate = async (
    request: Readonly<CreateRequest>,
    retryKey: string | null,
  ): Promise<StartedCreate> => {
    const startedAtMs = performance.now();

    const input = await request.readInput();

    const queued: { operationId: string | null } = { operationId: null };

    const prepared = await prepareNewImp(context, {
      ...input,
      onInserted: async (trx, imp) => {
        const outcome = await queueOperation(
          trx,
          operations.definition,
          {
            params: request.params,
            principal: formatOperationPrincipal(request.principal),
            targetId: imp.id,
            parentId: null,
            retryKey,
            undoRecord: {},
            now: context.now(),
          },
          operations.ids,
        );

        invariant(outcome.kind === 'queued', 'the create holds its key, which was free');

        queued.operationId = outcome.operationId;
      },
    });

    const started = Promise.withResolvers<string>();

    const runInBackground = async (): Promise<void> => {
      try {
        await turns.withNewImp(prepared.id, prepared.writeRecord, async (imp) => {
          const operationId = queued.operationId;

          invariant(operationId !== null, 'the row commits with its operation');

          started.resolve(operationId);

          await runHeld(imp, operationId, { startedAtMs, isResumed: false });
        });
      } catch (error) {
        if (queued.operationId !== null) {
          logStopped(prepared.id, error);
        }

        // no effect once the create has started
        started.reject(error);
      }
    };

    ignoreRejection(runInBackground(), 'runInBackground handles the failure');

    return { operationId: await started.promise, isRetry: false };
  };

  const resumeHeld = async (id: string, impId: string, kind: string) => {
    const begun = Promise.withResolvers<void>();

    const run = async () => {
      try {
        await turns.withImpId(
          impId,
          (imp) => {
            begun.resolve();

            return resumeWork(kind, id, imp);
          },
          buildRecoveryTurn(kind, id),
        );
      } catch (error) {
        logStopped(impId, error);

        if (kind === CREATE_KIND) {
          begun.resolve();
        } else {
          begun.reject(error);
        }
      }
    };

    ignoreRejection(run(), 'run logs recovery failures');

    await begun.promise;
  };

  return {
    startGrow: (imp, targetBytes, caller) =>
      operations.grows.start(imp, targetBytes, caller, growCalls),
    startRestart: async (imp, action) => {
      const queued = await operations.restarts.queue(imp, action, context.db, operations.ids);

      await runRestart(imp, queued.id, queued.guard);
    },
    startRestore: async (imp, checkpoint, caller) => {
      invariant(imp.state !== 'creating');

      const identity = checkpoint.identity;

      const input = {
        params: {
          checkpointId: checkpoint.id,
          storageKey: checkpoint.storageKey,
          needsNewIdentity: identity?.origin !== imp.id || identity.wasPending,
          before: imp.state,
        },
        targetId: imp.id,
        principal: caller === undefined ? 'impd' : formatOperationPrincipal(caller.id),
        parentId: null,
        retryKey: null,
      };

      const finish = await prepareRestart(imp);

      const queued = await withImpTransaction(context.db, async (trx, now) => {
        await requireLiveCaller(trx, caller, now);

        const definition = operations.restores.definition;

        return queueOperation(trx, definition, { ...input, now }, operations.ids);
      });

      invariant(queued.kind === 'queued');

      const runner = operations.findRunner();
      const id = queued.operationId;

      await operations.restores.runHeld(
        imp,
        id,
        { ...restoreCalls, prepareRestart: () => Promise.resolve(finish) },
        {
          run: (operationId) =>
            runner.run(operationId, { kind: RESTORE_KIND, targetId: imp.id, params: input.params }),
        },
      );

      const work = await readOperation(context.db, id);

      invariant(work !== null);

      const parked = context.listParked().find((entry) => entry.id === id);

      if (parked !== undefined) {
        throw new ImpdError('PARKED', {
          message: `restore ${id} is parked`,
          data: { operationId: id, why: parked.why },
        });
      }

      if (work.state === 'running' || work.state === 'queued') {
        throw buildStoppingError();
      }

      context.faults.forgetEnd(imp.id);

      if (work.state === 'cancelled') {
        throw new ImpdError('PRECONDITION_FAILED', {
          message: 'The checkpoint restore was cancelled before the disk changed.',
        });
      }

      if (work.state !== 'succeeded') {
        throw new ImpdError('INTERNAL_SERVER_ERROR', {
          message: `Could not restore checkpoint ${checkpoint.id} on ${imp.name}.`,
        });
      }

      const restored = await readImpById(context.db, imp.id);

      invariant(restored);

      return restored;
    },
    startCreate: (request) => {
      const callerKey = request.retryKey;

      if (callerKey === null) {
        return queueCreate(request, null);
      }

      const retryKey = formatRetryKey(request.principal, callerKey);

      return retries.runExclusive(retryKey, async () => {
        const outcome = await readRetryOutcome(context.db, {
          retryKey,
          kind: CREATE_KIND,
          params: request.params,
          principal: formatOperationPrincipal(request.principal),
          now: context.now(),
        });

        if (outcome?.kind === 'existing') {
          return { operationId: outcome.operationId, isRetry: true };
        }

        if (outcome?.kind === 'conflict') {
          throw buildRetryConflictError(callerKey);
        }

        return queueCreate(request, retryKey);
      });
    },
    resumeCreates: async () => {
      const open = await readOpenOperations(context.db);

      const parked = context.listParked();

      await Promise.all(
        open.map(async (operation) => {
          if (!resume.has(operation.kind)) {
            return;
          }

          invariant(operation.targetId !== null, 'an imp operation names its target');

          const impId = operation.targetId;
          const blocker = parked.find((entry) => entry.impIds.includes(impId));

          operations.findRunner().takeDeferred(operation, blocker?.id);

          if (blocker === undefined) {
            await resumeHeld(operation.id, impId, operation.kind);
          }
        }),
      );
    },
    retryParked: async (signal) => {
      const unfinished = await readMemoryForkPendingIds(context.db);

      const parked = context.listParked();

      const heldIds = new Set(parked.flatMap((entry) => entry.impIds));

      for (const id of unfinished) {
        if (!heldIds.has(id)) {
          ignoreRejection(retryCleanup(id, signal), 'retryCleanup logs failures');
        }
      }

      const pending = parked.filter((entry) => entry.canRetry && !retrying.has(entry.id));

      for (const entry of pending) {
        retrying.add(entry.id);

        ignoreRejection(runRetry(entry, signal), 'runRetry logs failures');
      }

      return pending.length;
    },
    steps: createCreateSteps({ context, ops: parts.ops, held }),
  };
}

function logStopped(impId: string, error: unknown): void {
  getImpdLogger('imps').warning('operation on imp {impId} stopped: {error}', {
    impId,
    error: getErrorMessage(error),
  });
}
