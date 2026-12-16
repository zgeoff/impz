import { defineReconciler } from '@impz/durable';
import type { ReconcilerDefinition } from '@impz/durable';
import type { ImpDatabase } from '../../platform/db/open-database';
import { removeExpiredMoveTickets } from '../../platform/db/read-move-ticket';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

const EXPIRE_INTERVAL_MS = 60_000;

// Removes the set tickets that no read began before their first-read deadline, so a start that
// failed on the sender frees what it held.
export function createMoveTicketExpirer(
  deps: Readonly<{ db: ImpDatabase; now: () => number }>,
): ReconcilerDefinition<ImpTransaction> {
  return defineReconciler<ImpTransaction>({
    name: 'move-ticket-expiry',
    intervalMs: EXPIRE_INTERVAL_MS,
    reconcile: async () => {
      const removed = await removeExpiredMoveTickets(deps.db, deps.now());

      return {
        outcome: removed > 0 ? 'changed' : 'unchanged',
        summary: `removed ${String(removed)} expired set ticket(s)`,
      };
    },
  });
}
