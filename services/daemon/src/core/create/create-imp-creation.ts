import type { PrincipalId } from '@impz/api';
import { queueOperation, readRetryOutcome } from '@impz/durable';
import type { OperationIdSource, OperationRunner } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import { formatRetryKey } from '../../platform/caller/format-retry-key';
import { formatOperationPrincipal } from '../../platform/db/format-operation-principal';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildRetryConflictError } from '../../platform/errors/build-retry-conflict-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildKeyedMutex } from '../../platform/process/keyed-mutex';
import type { ImpTurns } from '../turns/create-imp-turns';
import type { HeldRecord } from '../turns/types';
import { createCreateSteps } from './create-create-steps';
import type { CreateOperation, CreateParams, CreateSteps, HeldCreate } from './types';

interface CreateRequest<TInput> {
  // the create as the caller asked for it, which a retry must match
  readonly params: CreateParams;
  readonly principal: PrincipalId;
  readonly retryKey: string | null;

  // reads what the create needs, such as its image; a retry skips it
  readonly readInput: () => Promise<TInput>;
}

interface StartedCreate {
  readonly operationId: string;

  // whether the retry key named an earlier create, which this call returns
  readonly isRetry: boolean;
}

interface PreparedCreate {
  readonly id: string;
  readonly writeRecord: () => Promise<ImpRecord>;
}

export interface ImpCreation<TInput> {
  // Returns once the imp's row and the operation are stored, and goes on with the work
  readonly startCreate: (request: Readonly<CreateRequest<TInput>>) => Promise<StartedCreate>;

  // goes on with a create that a restart cut, under its imp's turn
  readonly resumeCreate: (imp: HeldRecord, operationId: string) => Promise<void>;
  readonly steps: CreateSteps;
}

interface ImpCreationDeps<TInput> extends Omit<Parameters<typeof createCreateSteps>[0], 'held'> {
  readonly now: () => number;
  readonly ids: OperationIdSource;
  readonly definition: CreateOperation;
  readonly findRunner: () => OperationRunner<ImpTransaction>;
  readonly turns: Pick<ImpTurns, 'withNewImp'>;

  // Refuses a create that can't work. `onInserted` runs last in the transaction that writes the
  // imp's row, so what it writes commits with the row.
  readonly prepare: (
    input: TInput,
    onInserted: (trx: ImpTransaction, imp: ImpRecord) => Promise<void>,
  ) => Promise<PreparedCreate>;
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
  ): Promise<void> => {
    held.set(imp.id, { ...run, imp, hasDisk: false, isDiskBroken: false, timing: {} });

    try {
      await deps.findRunner().run(operationId);
    } finally {
      held.delete(imp.id);
    }
  };

  const queueCreate = async (
    request: Readonly<CreateRequest<TInput>>,
    retryKey: string | null,
  ): Promise<StartedCreate> => {
    const startedAtMs = performance.now();

    const input = await request.readInput();

    const queued: { operationId: string | null } = { operationId: null };

    const prepared = await deps.prepare(input, async (trx, imp) => {
      const outcome = await queueOperation(
        trx,
        deps.definition,
        {
          params: request.params,
          principal: formatOperationPrincipal(request.principal),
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
    });

    const started = Promise.withResolvers<string>();

    const runInBackground = async (): Promise<void> => {
      try {
        await deps.turns.withNewImp(prepared.id, prepared.writeRecord, async (imp) => {
          const operationId = queued.operationId;

          invariant(operationId !== null, 'the row commits with its operation');

          started.resolve(operationId);

          await runHeld(imp, operationId, { startedAtMs, isResumed: false });
        });
      } catch (error) {
        if (queued.operationId !== null) {
          getImpdLogger('imps').warning('operation on imp {impId} stopped: {error}', {
            impId: prepared.id,
            error: getErrorMessage(error),
          });
        }

        // no effect once the create has started
        started.reject(error);
      }
    };

    ignoreRejection(runInBackground(), 'runInBackground handles the failure');

    return { operationId: await started.promise, isRetry: false };
  };

  return {
    startCreate: (request) => {
      const callerKey = request.retryKey;

      if (callerKey === null) {
        return queueCreate(request, null);
      }

      const retryKey = formatRetryKey(request.principal, callerKey);

      return retries.runExclusive(retryKey, async () => {
        const outcome = await readRetryOutcome(deps.db, {
          retryKey,
          kind: deps.definition.kind,
          params: request.params,
          principal: formatOperationPrincipal(request.principal),
          now: deps.now(),
        });

        return match(outcome)
          .with({ kind: 'existing' }, (existing) => ({
            operationId: existing.operationId,
            isRetry: true,
          }))
          .with({ kind: 'conflict' }, () => {
            throw buildRetryConflictError(callerKey);
          })
          .with(null, { kind: 'expired' }, () => queueCreate(request, retryKey))
          .exhaustive();
      });
    },
    resumeCreate: (imp, operationId) =>
      runHeld(imp, operationId, { startedAtMs: performance.now(), isResumed: true }),
    steps: createCreateSteps({ ...deps, held }),
  };
}
