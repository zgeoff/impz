import type { PrincipalId } from '@impz/api';
import { defineReconciler, queueOperation, readOpenOperations } from '@impz/durable';
import type { OperationIdSource, OperationRunner, ReconcilerDefinition } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { LockedImp } from '../../imps/imps/imp-lock';
import type { ImpCheckpointHooks } from '../../imps/imps/imp-service';
import { RESTORE_KIND } from '../../imps/imps/restore-kind';
import { readCheckpoint } from '../../platform/db/checkpoint-record';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import {
  buildInvalidStateError,
  buildNotFoundError,
} from '../../platform/errors/build-not-found-error';
import { formatOperationPrincipal } from '../../platform/principal/format-operation-principal';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { createRestoreSteps } from './create-restore-steps';
import type { RestoreStepDeps } from './create-restore-steps';
import type { RestoreOperation, RestoreSteps } from './define-restore-operation';

const RETRY_INTERVAL_MS = 60_000;

interface RestoreRequest {
  readonly target: ImpTarget;
  readonly checkpoint: string;
  readonly principal: PrincipalId;
}

export interface CheckpointRestores {
  // Returns the operation's ID once it is stored, and goes on with the work
  readonly startRestore: (request: Readonly<RestoreRequest>) => Promise<string>;

  // Goes on with each restore that a restart cut or that did not settle. It returns once each holds
  // its imp's lock.
  readonly resumeRestores: () => Promise<number>;

  // tries the restores that did not settle again
  readonly reconciler: ReconcilerDefinition<ImpTransaction>;
  readonly steps: RestoreSteps;
}

export interface CheckpointRestoreDeps extends Omit<RestoreStepDeps, 'held' | 'imps'> {
  readonly imps: RestoreStepDeps['imps'] & Pick<ImpCheckpointHooks, 'lockImp' | 'lockParkedImpId'>;
  readonly definition: RestoreOperation;
  readonly ids: OperationIdSource;
  readonly findRunner: () => Pick<OperationRunner<ImpTransaction>, 'run'>;
}

export function createCheckpointRestores(
  deps: Readonly<CheckpointRestoreDeps>,
): CheckpointRestores {
  // The restore runs whole under its imp's lock, and its steps find the lock here
  const held = new Map<string, LockedImp>();

  const runHeld = async (imp: LockedImp, operationId: string): Promise<void> => {
    held.set(imp.id, imp);

    try {
      await deps.findRunner().run(operationId);
    } finally {
      held.delete(imp.id);
    }
  };

  const queueRestore = async (
    imp: LockedImp,
    request: Readonly<RestoreRequest>,
  ): Promise<string> => {
    const checkpoint = await readCheckpoint(deps.db, imp.id, request.checkpoint);

    if (checkpoint === undefined) {
      throw buildNotFoundError('checkpoint', request.checkpoint);
    }

    const stateBefore = imp.state;

    if (stateBefore === 'creating') {
      throw buildInvalidStateError(
        stateBefore,
        ['running', 'sleeping', 'stopped', 'error'],
        'restore',
      );
    }

    const queued = await withImpTransaction(deps.db, (trx) =>
      queueOperation(
        trx,
        deps.definition,
        {
          params: { checkpointId: checkpoint.id, storageKey: checkpoint.storageKey, stateBefore },
          principal: formatOperationPrincipal(request.principal),
          targetId: imp.id,
          parentId: null,
          retryKey: null,
          now: deps.now(),
        },
        deps.ids,
      ),
    );

    return queued.operationId;
  };

  const resumeRestore = async (operationId: string, impId: string): Promise<void> => {
    const begun = Promise.withResolvers<void>();

    const runInBackground = async (): Promise<void> => {
      try {
        await deps.imps.lockParkedImpId(impId, async (imp) => {
          begun.resolve();

          invariant(imp !== undefined, 'an imp takes its open restore with it');

          await runHeld(imp, operationId);
        });
      } catch (error) {
        logStopped(impId, error);

        begun.resolve();
      }
    };

    ignoreRejection(runInBackground(), 'runInBackground handles the failure');

    await begun.promise;
  };

  const resumeRestores = async (): Promise<number> => {
    const open = await readOpenOperations(deps.db, { kind: RESTORE_KIND });

    const waiting = open.flatMap((operation) =>
      operation.targetId === null || held.has(operation.targetId)
        ? []
        : [{ id: operation.id, impId: operation.targetId }],
    );

    await Promise.all(waiting.map((restore) => resumeRestore(restore.id, restore.impId)));

    return waiting.length;
  };

  return {
    startRestore: (request) => {
      const started = Promise.withResolvers<string>();

      const runInBackground = async (): Promise<void> => {
        try {
          await deps.imps.lockImp(request.target, async (imp) => {
            const operationId = await queueRestore(imp, request);

            started.resolve(operationId);

            try {
              await runHeld(imp, operationId);
            } catch (error) {
              logStopped(imp.id, error);
            }
          });
        } catch (error) {
          // no effect once the restore has started
          started.reject(error);
        }
      };

      ignoreRejection(runInBackground(), 'runInBackground handles the failure');

      return started.promise;
    },
    resumeRestores,
    reconciler: defineReconciler<ImpTransaction>({
      name: 'checkpoint-restore-retry',
      intervalMs: RETRY_INTERVAL_MS,
      reconcile: async () => {
        const tried = await resumeRestores();

        return {
          outcome: tried > 0 ? 'changed' : 'unchanged',
          summary: `tried ${String(tried)} unsettled restore(s) again`,
        };
      },
    }),
    steps: createRestoreSteps({ ...deps, held }),
  };
}

function logStopped(impId: string, error: unknown): void {
  getImpdLogger('imps').warning('the restore of imp {impId} stopped: {error}', {
    impId,
    error: getErrorMessage(error),
  });
}
