import { createOperationRunner, createReconcilerRunner } from '@impz/durable';
import type {
  JsonValue,
  OperationDefinition,
  OperationRunner,
  ReconcilerRunner,
} from '@impz/durable';
import type { HostTapGuestNetwork } from '../host-net/leases/create-host-tap-guest-network';
import { createLeaseReleaser } from '../host-net/leases/create-lease-releaser';
import { createEventLogPruner } from '../platform/db/create-event-log-pruner';
import type { ImpDatabase } from '../platform/db/open-database';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { StartTimer } from '../platform/process/start-timer';
import { createArtifactRetention } from '../vm/storage/artifacts/create-artifact-retention';
import type { ArtifactSealer } from '../vm/storage/artifacts/create-artifact-sealer';
import type { StorageBackend } from '../vm/storage/storage-backend';

interface OperationDeps {
  readonly db: ImpDatabase;
  readonly now: () => number;
}

interface OperationRunnerDeps extends OperationDeps {
  readonly definitions: readonly OperationDefinition<JsonValue, ImpTransaction>[];
}

interface ReconcilerDeps extends OperationDeps {
  readonly network: Pick<HostTapGuestNetwork, 'listRetiringLeases' | 'releaseSlot'>;
  readonly operations: OperationRunner<ImpTransaction>;
  readonly storage: Pick<StorageBackend, 'removeArtifact'>;
  readonly artifactSealer: Pick<ArtifactSealer, 'reconciler'>;
  readonly startTimer: StartTimer;
}

// the one operation runner impd shares: startup recovery and the reconcilers both use it
export function createImpdOperations(deps: OperationRunnerDeps): OperationRunner<ImpTransaction> {
  return createOperationRunner({
    withTransaction: (run) => deps.db.transaction().execute(run),
    definitions: deps.definitions,
    changes: deps.db.log.changes,
    now: deps.now,
    log: getImpdLogger('events'),
  });
}

// every reconciler impd runs, in one table
export function registerReconcilers(deps: ReconcilerDeps): ReconcilerRunner {
  const log = getImpdLogger('events');

  const withTransaction = <T>(run: (trx: ImpTransaction) => Promise<T>): Promise<T> =>
    deps.db.transaction().execute(run);

  return createReconcilerRunner({
    reconcilers: [
      createEventLogPruner(deps.db, deps.now),
      createLeaseReleaser(deps.network),
      createArtifactRetention({ db: deps.db, storage: deps.storage }),
      deps.artifactSealer.reconciler,
    ],
    withTransaction,
    startOperation: deps.operations.start,
    log,
    now: deps.now,
    random: Math.random,
    startTimer: deps.startTimer,
  });
}
