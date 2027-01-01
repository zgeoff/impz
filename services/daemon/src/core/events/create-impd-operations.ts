import { createOperationRunner } from '@impz/durable';
import type {
  JsonValue,
  OperationDefinition,
  OperationIdSource,
  OperationRunner,
} from '@impz/durable';
import { commitImpWrites } from '../../platform/db/observe-imp-writes';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { getImpdLogger } from '../../platform/process/get-impd-logger';

interface OperationRunnerDeps {
  readonly db: ImpDatabase;
  readonly now: () => number;
  readonly pause: (delayMs: number) => Promise<void>;
  readonly ids: OperationIdSource;
  readonly definitions: readonly OperationDefinition<JsonValue, ImpTransaction>[];
  readonly stopping?: AbortSignal;
}

// The one operation runner impd shares: startup recovery and the reconcilers both use it.
export function createImpdOperations(deps: OperationRunnerDeps): OperationRunner<ImpTransaction> {
  return createOperationRunner({
    withTransaction: (run) => commitImpWrites(deps.db, run),
    definitions: deps.definitions,
    pause: deps.pause,
    changes: deps.db.log.changes,
    now: deps.now,
    ids: deps.ids,
    log: getImpdLogger('events'),
    stopping: deps.stopping,
  });
}
