import { createReconcilerRunner, defineReconciler } from '@impz/durable';
import type { OperationRunner, ReconcilerDefinition, ReconcilerRunner } from '@impz/durable';
import { createEventLogPruner } from '../platform/db/create-event-log-pruner';
import { commitImpWrites } from '../platform/db/observe-imp-writes';
import type { ImpDatabase } from '../platform/db/open-database';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { StartTimer } from '../platform/process/start-timer';
import type { ArtifactSealer } from './files/artifacts/create-artifact-sealer';
import { createLeaseReleaser } from './life/leases/create-lease-releaser';
import type { SlotLeases } from './life/leases/create-slot-leases';

interface ReconcilerDeps {
  readonly db: ImpDatabase;
  readonly now: () => number;
  readonly retryParked: (signal: AbortSignal) => Promise<number>;
  readonly network: Pick<SlotLeases, 'listRetiringLeases' | 'releaseSlot'>;
  readonly operations: Pick<OperationRunner<ImpTransaction>, 'start'>;
  readonly retention: ReconcilerDefinition<ImpTransaction>;
  readonly artifactSealer: Pick<ArtifactSealer, 'reconciler'>;
  readonly startTimer: StartTimer;
}

export interface CoreReconcilers {
  // Seals the files that wait for it now. Files that nobody runs for are sealed at the next start.
  readonly triggerSeal: () => void;

  // Runs the work with the seals alone: an operation that a restart resumes can wait for a seal, and
  // the other reconcilers start only after recovery has ended.
  readonly withSeals: (work: () => Promise<void>) => Promise<void>;
  readonly start: () => Promise<void>;
  readonly stop: () => Promise<void>;
}

// Every reconciler of the core, in one table
export function createCoreReconcilers(deps: Readonly<ReconcilerDeps>): CoreReconcilers {
  // the runner that a seal can ask, once it has started
  const running: { runner: ReconcilerRunner | null } = { runner: null };
  let stopAll: (() => Promise<void>) | null = null;

  const createRunner = (reconcilers: readonly ReconcilerDefinition<ImpTransaction>[]) =>
    createReconcilerRunner({
      reconcilers,
      withTransaction: (run) => commitImpWrites(deps.db, run),
      startOperation: deps.operations.start,
      log: getImpdLogger('events'),
      now: deps.now,
      random: Math.random,
      startTimer: deps.startTimer,
    });

  return {
    triggerSeal: () => running.runner?.trigger('artifact-seal'),
    withSeals: async (work) => {
      const seals = createRunner([deps.artifactSealer.reconciler]);

      try {
        await seals.start();

        running.runner = seals;

        await work();
      } finally {
        running.runner = null;

        await seals.stop();
      }
    },
    start: async () => {
      const all = createRunner([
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
      ]);

      stopAll = all.stop;

      await all.start();

      running.runner = all;
    },
    stop: async () => {
      await stopAll?.();
    },
  };
}
