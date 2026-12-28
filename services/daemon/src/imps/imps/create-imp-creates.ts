import type { PrincipalId } from '@impz/api';
import { queueOperation, readOpenOperations, readOperation, readRetryOutcome } from '@impz/durable';
import type { OperationIdSource, OperationRunner } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { buildRestoreCalls } from '../../core/life/restore/build-restore-calls';
import { RESTORE_KIND } from '../../core/life/restore/create-restore-operation';
import type { createRestoreOperation } from '../../core/life/restore/create-restore-operation';
import type { ImpTurns } from '../../core/turns/create-imp-turns';
import { toHeldRecord } from '../../core/turns/to-held-record';
import type { HeldRecord } from '../../core/turns/types';
import { readImpById, readMemoryForkPendingIds } from '../../platform/db/list-imps';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildRetryConflictError } from '../../platform/errors/build-retry-conflict-error';
import { formatOperationPrincipal } from '../../platform/principal/format-operation-principal';
import { formatRetryKey } from '../../platform/principal/format-retry-key';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildKeyedMutex } from '../../platform/process/keyed-mutex';
import { buildFirecrackerHandle } from '../../vm/imps-contract/vm-handle';
import { FORK_KIND, ForkParamsSchema } from '../../vm/runtime/fork-params';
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
  // Returns once the imp's row and the operation are stored, and goes on with the work
  readonly startCreate: (request: Readonly<CreateRequest>) => Promise<StartedCreate>;

  // Goes on with each create that a restart cut. It returns once each holds its imp's turn.
  readonly resumeCreates: () => Promise<void>;
  readonly retryParked: (signal: AbortSignal) => Promise<number>;
  readonly steps: CreateSteps;
}

export interface ImpCreateOperations {
  readonly definition: CreateOperation;
  readonly restores: ReturnType<typeof createRestoreOperation>;
  readonly ids: OperationIdSource;
  readonly findRunner: () => Pick<OperationRunner<ImpTransaction>, 'run' | 'takeDeferred'>;
}

interface ImpCreateParts {
  readonly writeForkFailure: (source: HeldRecord, error: unknown) => Promise<void>;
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
  const restoreCalls = buildRestoreCalls(context, parts.ops);

  const runRestore = (imp: HeldRecord, id: string) =>
    operations.restores.runHeld(imp, id, restoreCalls, operations.findRunner());

  // two calls with one key at once would both find it free
  const retries = buildKeyedMutex();

  // The create runs whole under its imp's turn, and its steps find the turn here
  const held = new Map<string, HeldCreate>();

  const runHeld = async (
    imp: HeldRecord,
    operationId: string,
    run: Pick<HeldCreate, 'startedAtMs' | 'isResumed'>,
  ): Promise<void> => {
    context.sessionLogs.admitImp(imp.id);
    held.set(imp.id, { ...run, imp, hasDisk: false, isDiskBroken: false, timing: {} });

    try {
      await operations.findRunner().run(operationId);
    } finally {
      held.delete(imp.id);
    }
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
      getImpdLogger('imps').warning('retry of fork cleanup for imp {impId} failed: {error}', {
        impId: id,
        error: getErrorMessage(error),
      });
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
        if (heldImp !== undefined && entry.kind === RESTORE_KIND) {
          await runRestore(heldImp, entry.id);

          return;
        }

        await (heldImp !== undefined && entry.kind === CREATE_KIND
          ? runHeld(heldImp, entry.id, { startedAtMs: performance.now(), isResumed: true })
          : operations.findRunner().run(entry.id));

        return;
      }

      await turns.tryWithImp(
        id,
        async (imp) => {
          if (context.tracker.count(id) > 0) {
            return;
          }

          await retry(index + 1, heldImp ?? imp);

          if (imp === undefined || context.listParked().some((item) => item.impIds.includes(id))) {
            return;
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

          if (imp.state === 'error' && imp.vmId !== null) {
            const handle = buildFirecrackerHandle(imp.vmId);

            if (!(await context.vms.probeVm(handle))) {
              context.admission.release(id);
            }
          }
        },
        { retryId: entry.id },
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

  const resumeHeld = async (operationId: string, impId: string, kind: string): Promise<void> => {
    const begun = Promise.withResolvers<void>();

    const runInBackground = async (): Promise<void> => {
      try {
        await turns.withImpId(impId, async (imp) => {
          begun.resolve();

          if (imp === undefined) {
            await operations.findRunner().run(operationId);

            return;
          }

          if (kind === RESTORE_KIND) {
            await runRestore(imp, operationId);

            return;
          }

          await runHeld(imp, operationId, { startedAtMs: performance.now(), isResumed: true });
        });
      } catch (error) {
        if (kind === RESTORE_KIND) {
          begun.reject(error);
        }

        logStopped(impId, error);

        begun.resolve();
      }
    };

    ignoreRejection(runInBackground(), 'runInBackground handles the failure');

    await begun.promise;
  };

  return {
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
      const open = [
        ...(await readOpenOperations(context.db, { kind: CREATE_KIND })),
        ...(await readOpenOperations(context.db, { kind: RESTORE_KIND })),
      ];

      const parked = context.listParked();

      await Promise.all(
        open.map(async (operation) => {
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
