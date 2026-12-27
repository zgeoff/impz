import { createOperationRunner, createReconcilerRunner, defineReconciler } from '@impz/durable';
import type {
  JsonValue,
  OperationDefinition,
  OperationIdSource,
  OperationRunner,
  ReconcilerDefinition,
  ReconcilerRunner,
} from '@impz/durable';
import type { HostTapGuestNetwork } from '../host-net/leases/create-host-tap-guest-network';
import { createLeaseReleaser } from '../host-net/leases/create-lease-releaser';
import { createEventLogPruner } from '../platform/db/create-event-log-pruner';
import { commitImpWrites } from '../platform/db/observe-imp-writes';
import type { ImpDatabase } from '../platform/db/open-database';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { StartTimer } from '../platform/process/start-timer';
import type { ArtifactSealer } from '../vm/storage/artifacts/create-artifact-sealer';
import type { StorageGate } from '../vm/storage/storage-gate';

interface OperationDeps {
  readonly db: ImpDatabase;
  readonly now: () => number;
}

interface OperationRunnerDeps extends OperationDeps {
  readonly pause: (delayMs: number) => Promise<void>;
  readonly storageGate: Pick<StorageGate, 'join'>;
  readonly ids: OperationIdSource;
  readonly definitions: readonly OperationDefinition<JsonValue, ImpTransaction>[];
}

interface ReconcilerDeps extends OperationDeps {
  readonly retryParked: (signal: AbortSignal) => Promise<number>;
  readonly network: Pick<HostTapGuestNetwork, 'listRetiringLeases' | 'releaseSlot'>;
  readonly operations: OperationRunner<ImpTransaction>;
  readonly retention: ReconcilerDefinition<ImpTransaction>;
  readonly artifactSealer: Pick<ArtifactSealer, 'reconciler'>;
  readonly moveExpirers: readonly ReconcilerDefinition<ImpTransaction>[];
  readonly startTimer: StartTimer;
}

// The one operation runner impd shares: startup recovery and the reconcilers both use it. Each
// transaction runs in the gate's `join`, so a sweep that holds the gate alone never waits on a
// transaction whose step is waiting for the gate.
export function createImpdOperations(deps: OperationRunnerDeps): OperationRunner<ImpTransaction> {
  return createOperationRunner({
    withTransaction: (run) => deps.storageGate.join(() => commitImpWrites(deps.db, run)),
    definitions: deps.definitions,
    pause: deps.pause,
    changes: deps.db.log.changes,
    now: deps.now,
    ids: deps.ids,
    log: getImpdLogger('events'),
  });
}

// every reconciler impd runs, in one table
export function registerReconcilers(deps: ReconcilerDeps): ReconcilerRunner {
  const log = getImpdLogger('events');

  const withTransaction = <T>(run: (trx: ImpTransaction) => Promise<T>): Promise<T> =>
    commitImpWrites(deps.db, run);

  return createReconcilerRunner({
    reconcilers: [
      createEventLogPruner(deps.db, deps.now),
      defineReconciler<ImpTransaction>({
        name: 'retry-parked',
        intervalMs: 60_000,
        reconcile: async (ctx) => {
          const count = await deps.retryParked(ctx.signal);

          return {
            outcome: count === 0 ? 'unchanged' : 'changed',
            summary: `retried ${String(count)} parked operations`,
          };
        },
      }),
      createLeaseReleaser(deps.network),
      deps.retention,
      deps.artifactSealer.reconciler,
      ...deps.moveExpirers,
    ],
    withTransaction,
    startOperation: deps.operations.start,
    log,
    now: deps.now,
    random: Math.random,
    startTimer: deps.startTimer,
  });
}

// The seal reconciler alone, which startup recovery runs: an operation that a restart resumes can
// wait for a seal, and the full runner starts only after recovery has ended.
export function registerSealReconciler(
  deps: Pick<ReconcilerDeps, 'db' | 'now' | 'operations' | 'artifactSealer' | 'startTimer'>,
): ReconcilerRunner {
  return createReconcilerRunner({
    reconcilers: [deps.artifactSealer.reconciler],
    withTransaction: (run) => commitImpWrites(deps.db, run),
    startOperation: deps.operations.start,
    log: getImpdLogger('events'),
    now: deps.now,
    random: Math.random,
    startTimer: deps.startTimer,
  });
}
