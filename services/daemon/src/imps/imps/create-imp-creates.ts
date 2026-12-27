import type { PrincipalId } from '@impz/api';
import { queueOperation, readOpenOperations, readOperation, readRetryOutcome } from '@impz/durable';
import type { OperationIdSource, OperationRunner } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { readImpById, readMemoryForkPendingIds } from '../../platform/db/list-imps';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildRetryConflictError } from '../../platform/errors/build-retry-conflict-error';
import { formatOperationPrincipal } from '../../platform/principal/format-operation-principal';
import { formatRetryKey } from '../../platform/principal/format-retry-key';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildKeyedMutex } from '../../platform/process/keyed-mutex';
import { FORK_KIND, ForkParamsSchema } from '../../vm/runtime/fork-params';
import { createCreateSteps } from './create-create-steps';
import type { HeldCreate } from './create-create-steps';
import { CREATE_KIND } from './create-operation';
import type { CreateOperation, CreateParams, CreateSteps } from './create-operation';
import { findImpHandle } from './find-imp-handle';
import type { ImpContext } from './imp-context';
import type { ImpLock, LockedImp } from './imp-lock';
import { toLockedImp } from './imp-lock';
import type { ImpVmOps } from './imp-vm-ops';
import { prepareNewImp } from './prepare-new-imp';
import type { CreateImpInput } from './prepare-new-imp';
import { writeForkedSourceFailure } from './write-forked-source-failure';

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

  // Goes on with each create that a restart cut. It returns once each holds its imp's lock.
  readonly resumeCreates: () => Promise<void>;
  readonly retryParked: (signal: AbortSignal) => Promise<number>;
  readonly steps: CreateSteps;
}

export interface ImpCreateOperations {
  readonly definition: CreateOperation;
  readonly ids: OperationIdSource;
  readonly findRunner: () => Pick<OperationRunner<ImpTransaction>, 'run' | 'takeDeferred'>;
}

interface ImpCreateParts {
  readonly removeFailedFork: (imp: LockedImp) => Promise<void>;
  readonly context: ImpContext;
  readonly lock: ImpLock;
  readonly ops: ImpVmOps;
  readonly operations: ImpCreateOperations;
}

export function createImpCreates(parts: Readonly<ImpCreateParts>): ImpCreates {
  const context = parts.context;
  const lock = parts.lock;
  const operations = parts.operations;

  // two calls with one key at once would both find it free
  const retries = buildKeyedMutex();

  // The create runs whole under its imp's lock, and its steps find the lock here
  const held = new Map<string, HeldCreate>();

  const runHeld = async (
    imp: LockedImp,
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
      await lock.tryWithImpId(id, async (imp) => {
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
    const retry = async (index: number, heldImp?: LockedImp): Promise<void> => {
      const id = entry.impIds[index];

      if (
        signal.aborted ||
        !context.listParked().some((item) => item.id === entry.id && item.canRetry)
      ) {
        return;
      }

      if (id === undefined) {
        await (heldImp !== undefined && entry.kind === CREATE_KIND
          ? runHeld(heldImp, entry.id, { startedAtMs: performance.now(), isResumed: true })
          : operations.findRunner().run(entry.id));

        return;
      }

      await lock.tryWithImpId(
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

            const current = toLockedImp(imp, fresh);

            if (id === entry.targetId && current.state === 'creating') {
              await parts.removeFailedFork(current);

              return;
            }

            const source = findImpHandle(current);
            const params = ForkParamsSchema.parse(entry.params);

            if (
              id === params.impId &&
              source?.vmId === params.vmId &&
              current.state === 'running'
            ) {
              await writeForkedSourceFailure(
                { context, updateState: parts.ops.updateState },
                current,
                source,
                ended.error?.message ?? 'the fork failed',
              );
            }
          }

          if (imp.state === 'error') {
            const handle = findImpHandle(imp);

            if (handle !== null && !(await context.vms.probeVm(handle))) {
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
        await lock.withNewImp(prepared.id, prepared.writeRecord, async (imp) => {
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

  const resumeCreate = async (operationId: string, impId: string): Promise<void> => {
    const begun = Promise.withResolvers<void>();

    const runInBackground = async (): Promise<void> => {
      try {
        await lock.withImpId(impId, async (imp) => {
          const running =
            imp === undefined
              ? operations.findRunner().run(operationId)
              : runHeld(imp, operationId, { startedAtMs: performance.now(), isResumed: true });

          begun.resolve();

          await running;
        });
      } catch (error) {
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
      const open = await readOpenOperations(context.db, { kind: CREATE_KIND });

      const parked = context.listParked();

      await Promise.all(
        open.map(async (operation) => {
          invariant(operation.targetId !== null, 'a create names the imp it makes');

          const impId = operation.targetId;
          const blocker = parked.find((entry) => entry.impIds.includes(impId));

          operations.findRunner().takeDeferred(operation, blocker?.id);

          if (blocker === undefined) {
            await resumeCreate(operation.id, impId);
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
  getImpdLogger('imps').warning('the create of imp {impId} stopped: {error}', {
    impId,
    error: getErrorMessage(error),
  });
}
