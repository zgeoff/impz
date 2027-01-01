import { readOperation } from '@impz/durable';
import type { JsonValue, OperationDefinition, OperationRunner } from '@impz/durable';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import type { HostCall } from '../api/types';
import type { Beginner } from '../core/events/create-beginner';
import { formatOperationPrincipal } from '../core/events/format-operation-principal';
import type { StorageGcService } from '../core/files/create-storage-gc';
import type { openTableCore } from '../core/tables/open-table-core';
import { buildRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { ImpDatabase } from '../platform/db/open-database';
import { toJsonValue } from '../platform/db/to-json-value';
import { withImpSavepoint } from '../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import { buildStoppingError } from '../platform/errors/build-not-found-error';
import type {
  BackupsDeps,
  HostUpkeepDeps,
  createBackupOperations,
  createCleanUpOperation,
} from './create-parts';
import { requireAccepted } from './require-accepted';

export interface HostWorkSources {
  readonly db: ImpDatabase;
  readonly core: Pick<Awaited<ReturnType<typeof openTableCore>>, 'transact'>;
  readonly operations: Pick<OperationRunner<ImpTransaction>, 'start' | 'run'>;
  readonly beginner: Pick<Beginner, 'runApart' | 'noteStored'>;
  readonly cleanUpOperation: ReturnType<typeof createCleanUpOperation>;
  readonly backupOperations: ReturnType<typeof createBackupOperations>;
}

// who asks for the work, and the check that runs in the commit that stores it
type HostWorkCall = Pick<HostCall, 'by' | 'caller'>;

interface HostWork {
  readonly cleanUp: HostUpkeepDeps['work']['cleanUp'];
  readonly runBackupOperation: BackupsDeps['runOperation'];
}

// Work on the host itself. Each piece stores one operation that names no imp, and waits for its end.
export function createHostWork(
  gc: Pick<StorageGcService, 'runGc'>,
  sources: HostWorkSources,
): HostWork {
  sources.cleanUpOperation.connect(async (ask, signal) => {
    const report = await gc.runGc(ask, signal);

    return toJsonValue(report);
  });

  const runStored = async <Params extends JsonValue>(
    definition: OperationDefinition<Params, ImpTransaction>,
    params: Params,
    call: HostWorkCall,
  ): Promise<{ readonly result: unknown } | Refused> => {
    const input = {
      params,
      targetId: null,
      principal: formatOperationPrincipal(call.caller.principal.id),
      parentId: null,
      retryKey: null,
    };

    // apart from the call, so that no work on an imp takes the name of this caller
    const queued = await sources.beginner.runApart(() =>
      sources.operations.start(definition, input, async (trx) => {
        const checked = await withImpSavepoint(trx, (joined) =>
          sources.core.transact(call.by, joined),
        );

        requireAccepted(checked);
      }),
    );

    const id = queued.operationId;

    sources.beginner.noteStored(id);

    await sources.operations.run(id);

    return requireEnd(sources.db, id);
  };

  return {
    cleanUp: (ask, call) => runStored(sources.cleanUpOperation.definition, ask, call),

    runBackupOperation: (name, work, call) =>
      sources.backupOperations.runStored(
        name,
        async (signal) => {
          const report = await work(signal);

          return toJsonValue(report);
        },
        (definition, params) => runStored(definition, params, call),
      ),
  };
}

async function requireEnd(
  db: ImpDatabase,
  id: string,
): Promise<{ readonly result: unknown } | Refused> {
  const ended = await readOperation(db, id);

  invariant(ended !== null, `operation ${id} went as it ended`);

  return match(ended.state)
    .with('succeeded', () => ({ result: ended.result }))
    .with('cancelled', () => buildRefused('CANCELLED', 'The operation was cancelled.'))
    .with('failed', 'unknown', () => {
      const error = ended.error;

      // an error that its step gave no code is for the log alone
      if (error === null || error.code === 'step_failed') {
        throw new Error(error?.message ?? `operation ${id} failed without an error`);
      }

      return buildRefused(error.code, error.message);
    })
    .with('queued', 'running', () => {
      throw buildStoppingError();
    })
    .exhaustive();
}
