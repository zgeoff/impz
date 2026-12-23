import type { PrincipalId } from '@impz/api';
import { queueOperation, readOpenOperations, readRetryOutcome } from '@impz/durable';
import type { OperationIdSource, OperationRunner } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { ImpdError } from '../../platform/errors/impd-error';
import { formatOperationPrincipal } from '../../platform/principal/format-operation-principal';
import { formatRetryKey } from '../../platform/principal/format-retry-key';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildKeyedMutex } from '../../platform/process/keyed-mutex';
import { createCreateSteps } from './create-create-steps';
import type { HeldCreate } from './create-create-steps';
import { CREATE_KIND } from './create-operation';
import type { CreateOperation, CreateParams, CreateSteps } from './create-operation';
import type { ImpContext } from './imp-context';
import type { ImpLock, LockedImp } from './imp-lock';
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

export interface ImpCreates {
  // Returns the ID of the create's operation once the imp's row and the operation are stored, and
  // goes on with the work. A retry returns the operation that its key already names.
  readonly startCreate: (request: Readonly<CreateRequest>) => Promise<string>;

  // Goes on with each create that a restart cut. It returns once each holds its imp's lock.
  readonly resumeCreates: () => Promise<void>;
  readonly steps: CreateSteps;
}

export interface ImpCreateOperations {
  readonly definition: CreateOperation;
  readonly ids: OperationIdSource;
  readonly findRunner: () => Pick<OperationRunner<ImpTransaction>, 'run'>;
}

interface ImpCreateParts {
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
    held.set(imp.id, { ...run, imp, hasDisk: false, timing: {} });

    try {
      await operations.findRunner().run(operationId);
    } finally {
      held.delete(imp.id);
    }
  };

  const queueCreate = async (
    request: Readonly<CreateRequest>,
    retryKey: string | null,
  ): Promise<string> => {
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

    return started.promise;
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
      if (request.retryKey === null) {
        return queueCreate(request, null);
      }

      const retryKey = formatRetryKey(request.principal, request.retryKey);

      return retries.runExclusive(retryKey, async () => {
        const outcome = await readRetryOutcome(context.db, {
          retryKey,
          kind: CREATE_KIND,
          params: request.params,
          principal: formatOperationPrincipal(request.principal),
          now: context.now(),
        });

        if (outcome?.kind === 'existing') {
          return outcome.operationId;
        }

        if (outcome?.kind === 'conflict') {
          throw new ImpdError('CONFLICT', {
            message: `the retry key names operation ${outcome.operationId}, which was asked for with other input`,
            data: { kind: 'operation', name: outcome.operationId },
          });
        }

        return queueCreate(request, retryKey);
      });
    },
    resumeCreates: async () => {
      const open = await readOpenOperations(context.db, { kind: CREATE_KIND });

      await Promise.all(
        open.map((operation) => {
          invariant(operation.targetId !== null, 'a create names the imp it makes');

          return resumeCreate(operation.id, operation.targetId);
        }),
      );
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
