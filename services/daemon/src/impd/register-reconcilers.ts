import { createOperationRunner, createReconcilerRunner, defineReconciler } from '@impz/durable';
import type {
  JsonValue,
  OperationDefinition,
  OperationIdSource,
  OperationRunner,
  ReconcilerDefinition,
  ReconcilerRunner,
} from '@impz/durable';
import type { ArtifactSealer } from '../core/files/artifacts/create-artifact-sealer';
import { createLeaseReleaser } from '../core/life/leases/create-lease-releaser';
import type { SlotLeases } from '../core/life/leases/create-slot-leases';
import { createEventLogPruner } from '../platform/db/create-event-log-pruner';
import { commitImpWrites } from '../platform/db/observe-imp-writes';
import type { ImpDatabase } from '../platform/db/open-database';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { StartTimer } from '../platform/process/start-timer';

interface OperationDeps {
  readonly db: ImpDatabase;
  readonly now: () => number;
}

interface OperationRunnerDeps extends OperationDeps {
  readonly pause: (delayMs: number) => Promise<void>;
  readonly ids: OperationIdSource;
  readonly definitions: readonly OperationDefinition<JsonValue, ImpTransaction>[];
  readonly stopping?: AbortSignal;
}

interface ReconcilerDeps extends OperationDeps {
  readonly retryParked: (signal: AbortSignal) => Promise<number>;
  readonly network: Pick<SlotLeases, 'listRetiringLeases' | 'releaseSlot'>;
  readonly operations: OperationRunner<ImpTransaction>;
  readonly retention: ReconcilerDefinition<ImpTransaction>;
  readonly artifactSealer: Pick<ArtifactSealer, 'reconciler'>;
  readonly moveExpirers: readonly ReconcilerDefinition<ImpTransaction>[];
  readonly startTimer: StartTimer;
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
