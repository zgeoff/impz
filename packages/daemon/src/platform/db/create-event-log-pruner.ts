import { defineReconciler, pruneEvents, pruneOperations } from '@impz/durable';
import type { ReconcilerDefinition } from '@impz/durable';
import type { ImpDatabase } from './open-database';
import type { ImpTransaction } from './with-imp-transaction';
import { withImpTransaction } from './with-imp-transaction';

const PRUNE_INTERVAL_MS = 3_600_000;

// keeps the event log to its retention: 7 days or 100,000 events, whichever keeps less. The same
// pass removes the operations that ended long ago, with their steps.
export function createEventLogPruner(
  db: ImpDatabase,
  now: () => number,
): ReconcilerDefinition<ImpTransaction> {
  return defineReconciler<ImpTransaction>({
    name: 'event-log-prune',
    intervalMs: PRUNE_INTERVAL_MS,
    reconcile: async () => {
      const removed = await withImpTransaction(db, async (trx) => ({
        events: await pruneEvents(trx, now()),
        operations: await pruneOperations(trx, now()),
      }));

      return {
        outcome: removed.events + removed.operations > 0 ? 'changed' : 'unchanged',
        summary: `removed ${String(removed.events)} event(s) and ${String(removed.operations)} operation(s)`,
      };
    },
  });
}
