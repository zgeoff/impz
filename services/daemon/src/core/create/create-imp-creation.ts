import { queueOperation, readOperation, readRetryOutcome } from '@impz/durable';
import type { Operation, OperationIdSource, OperationRunner } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { buildKeyedMutex } from '@impz/shared/limits/keyed-mutex';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import type { ImpTransaction } from '../../platform/db/open-database';
import { ImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildRetryConflictRefusal } from '../errors/build-retry-conflict-refusal';
import { buildStoppingRefusal } from '../errors/build-stopping-refusal';
import { RefusalError } from '../errors/refusal-error';
import { withRefusalAnswer } from '../errors/with-refusal-answer';
import { formatOperationPrincipal } from '../events/format-operation-principal';
import { formatRetryKey } from '../events/format-retry-key';
import { readImpById } from '../rows/list-imps';
import type { ImpRecord } from '../rows/list-imps';
import type { ClaimToken } from '../rows/types';
import { buildRefused, isRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import type { ImpTurns } from '../turns/create-imp-turns';
import type { HeldRecord } from '../turns/types';
import { START_PARAM } from './constants';
import { createCreateSteps } from './create-create-steps';
import { toVisibleCreate } from './to-visible-create';
import type {
  CreateOperation,
  CreateRequest,
  HeldCreate,
  ImpCreation,
  RunCreateRequest,
  StartedCreate,
} from './types';

interface PreparedCreate {
  readonly id: string;
  readonly writeRecord: () => Promise<ImpRecord | Refused>;

  // of the claim that commits with the row
  readonly token?: ClaimToken | undefined;
}

interface QueuedCreate {
  readonly operationId: string;
  readonly impID: string;

  // settles when this process stops its work on the create, with the error that a step ended with
  readonly ended: Promise<unknown>;
}

interface ImpCreationDeps<TInput> extends Omit<Parameters<typeof createCreateSteps>[0], 'held'> {
  readonly ids: OperationIdSource;
  readonly definition: CreateOperation;
  readonly findRunner: () => OperationRunner<ImpTransaction>;
  readonly turns: Pick<ImpTurns, 'withNewImp'>;

  // Refuses a create that can't work. `onInserted` runs last in the transaction that writes the
  // imp's row, so what it writes commits with the row.
  readonly prepare: (
    input: TInput,
    create: Readonly<{
      start: 'stopped' | undefined;
      onInserted: (trx: ImpTransaction, imp: ImpRecord) => Promise<void>;
    }>,
  ) => Promise<PreparedCreate | Refused>;
}

export function createImpCreation<TInput>(
  deps: Readonly<ImpCreationDeps<TInput>>,
): ImpCreation<TInput> {
  // two calls with one key at once would both find it free
  const retries = buildKeyedMutex();

  // The create runs whole under its imp's turn, and its steps find the turn here
  const held = new Map<string, HeldCreate>();

  const runHeld = async (
    imp: HeldRecord,
    operationId: string,
    run: Pick<HeldCreate, 'startedAtMs' | 'isResumed'>,
  ): Promise<unknown> => {
    const create: HeldCreate = { ...run, imp, hasDisk: false, failure: undefined, timing: {} };

    held.set(imp.id, create);

    try {
      await deps.findRunner().run(operationId);

      return create.failure;
    } finally {
      held.delete(imp.id);
    }
  };

  const queueCreate = async (
    request: Readonly<RunCreateRequest<TInput>>,
    retryKey: string | null,
  ): Promise<QueuedCreate | Refused> => {
    const startedAtMs = performance.now();
    const start = request.start;

    const input = await request.readInput();

    if (isRefused(input)) {
      return input;
    }

    const queued: { operationId: string | null } = { operationId: null };

    const onInserted = async (trx: ImpTransaction, imp: ImpRecord): Promise<void> => {
      const outcome = await queueOperation(
        trx,
        deps.definition,
        {
          params: { ...request.params, ...(start !== undefined && { [START_PARAM]: start }) },
          principal:
            request.principal === null ? 'impd' : formatOperationPrincipal(request.principal),
          targetId: imp.id,
          parentId: null,
          retryKey,
          undoRecord: {},
          now: deps.now(),
        },
        deps.ids,
      );

      invariant(outcome.kind === 'queued', 'the create holds its key, which was free');

      queued.operationId = outcome.operationId;
    };

    const prepared = await deps.prepare(input, { start, onInserted });

    if (isRefused(prepared)) {
      return prepared;
    }

    const started = Promise.withResolvers<string | Refused>();

    const runInBackground = async (): Promise<unknown> => {
      try {
        const ended = await deps.turns.withNewImp(
          prepared.id,
          prepared.writeRecord,
          (imp) => {
            const operationId = queued.operationId;

            invariant(operationId !== null, 'the row commits with its operation');

            started.resolve(operationId);
            request.onStored?.(operationId);

            return runHeld(imp, operationId, { startedAtMs, isResumed: false });
          },
          prepared.token,
        );

        // no effect once the create has started
        if (isRefused(ended)) {
          started.resolve(ended);
        }

        return ended;
      } catch (error) {
        if (queued.operationId !== null) {
          getImpdLogger('imps').warning('operation on imp {impId} stopped: {error}', {
            impId: prepared.id,
            error: getErrorMessage(error),
          });
        }

        // no effect once the create has started
        started.reject(error);

        return error;
      }
    };

    const ended = runInBackground();

    ignoreRejection(ended, 'runInBackground handles the failure');

    const operationId = await started.promise;

    return isRefused(operationId) ? operationId : { operationId, impID: prepared.id, ended };
  };

  const cancelCreate = async (operationId: string): Promise<void> => {
    try {
      await deps.findRunner().cancel(operationId);
    } catch (error) {
      getImpdLogger('imps').warning('could not cancel create {operationId}: {error}', {
        operationId,
        error: getErrorMessage(error),
      });
    }
  };

  // Waits until the create has ended, also after a cancel, so nothing of it is left at work
  const waitForEnd = async (
    queued: Readonly<QueuedCreate>,
    signal: AbortSignal | undefined,
  ): Promise<unknown> => {
    const cancel = () => {
      ignoreRejection(cancelCreate(queued.operationId), 'cancelCreate logs the failure');
    };

    if (signal?.aborted === true) {
      cancel();
    } else {
      signal?.addEventListener('abort', cancel, { once: true });
    }

    try {
      return await queued.ended;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  };

  const startNewCreate = async (
    request: Readonly<CreateRequest<TInput>>,
    retryKey: string | null,
  ): Promise<StartedCreate | Refused> => {
    const queued = await queueCreate(request, retryKey);

    return isRefused(queued) ? queued : { operationId: queued.operationId, isRetry: false };
  };

  const startCreate = (
    request: Readonly<CreateRequest<TInput>>,
  ): Promise<StartedCreate | Refused> => {
    const callerKey = request.retryKey;
    const principal = request.principal;

    if (callerKey === null) {
      return startNewCreate(request, null);
    }

    invariant(principal !== null, 'a retry key belongs to a caller');

    const retryKey = formatRetryKey(principal, callerKey);

    return retries.runExclusive(retryKey, async () => {
      const outcome = await readRetryOutcome(deps.db, {
        retryKey,
        kind: deps.definition.kind,
        params: request.params,
        principal: formatOperationPrincipal(principal),
        now: deps.now(),
      });

      return match(outcome)
        .with({ kind: 'existing' }, (existing) => ({
          operationId: existing.operationId,
          isRetry: true,
        }))
        .with({ kind: 'conflict' }, () => buildRetryConflictRefusal(callerKey))
        .with(null, { kind: 'expired' }, () => startNewCreate(request, retryKey))
        .exhaustive();
    });
  };

  const runCreate = async (
    request: Readonly<RunCreateRequest<TInput>>,
  ): Promise<ImpRecord | Refused> => {
    const queued = await queueCreate(request, null);

    if (isRefused(queued)) {
      return queued;
    }

    const failure = await waitForEnd(queued, request.signal);
    const operation = await readOperation(deps.db, queued.operationId);

    if (operation?.state !== 'succeeded') {
      request.signal?.throwIfAborted();
      const parked = deps.findRunner().readParked(queued.operationId);

      throw failure instanceof Error ? failure : buildCreateError(operation, parked);
    }

    const imp = await readImpById(deps.db, queued.impID);

    return imp ?? buildRefused('NOT_FOUND', 'the new imp was removed as it started');
  };

  return {
    startCreate: (request) => withRefusalAnswer(() => startCreate(request)),
    runCreate: (request) => withRefusalAnswer(() => runCreate(request)),
    resumeCreate: async (imp, operationId) => {
      await runHeld(imp, operationId, { startedAtMs: performance.now(), isResumed: true });
    },
    steps: createCreateSteps({ ...deps, held }),
  };
}

// Why a create with no failed step didn't succeed: somebody cancelled it, its guest died after the
// boot, its last step couldn't be stored, or impd's stop cut the create between two steps
function buildCreateError(
  operation: Readonly<Operation> | null,
  parked: { readonly why: string } | null,
): Error {
  // one whose clean-up is stuck has ended for its caller
  const visible = operation === null ? null : toVisibleCreate(operation);

  if (visible?.state === 'cancelled') {
    return new RefusalError(buildRefused('CANCELLED', 'the create was cancelled'));
  }

  const error = visible?.error ?? null;

  if (error !== null) {
    return new ImpdError(error.code, { message: error.message });
  }

  const refused =
    parked === null
      ? buildStoppingRefusal()
      : buildRefused('SERVICE_UNAVAILABLE', `the create is parked: ${parked.why}`);

  return new RefusalError(refused);
}
