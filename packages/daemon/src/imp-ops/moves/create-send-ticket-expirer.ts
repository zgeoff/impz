import { defineReconciler } from '@impz/durable';
import type { ReconcilerDefinition } from '@impz/durable';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { SendTickets } from './create-send-tickets';

const EXPIRE_INTERVAL_MS = 60_000;

// Records `aborted` for each send ticket past its expiry that has no outcome, and does what an
// abort does: the imp leaves `sending` and the set is released. Then it removes the finished
// tickets that expired more than 7 days ago.
export function createSendTicketExpirer(
  tickets: Pick<SendTickets, 'expire' | 'removeFinished'>,
): ReconcilerDefinition<ImpTransaction> {
  return defineReconciler<ImpTransaction>({
    name: 'send-ticket-expiry',
    intervalMs: EXPIRE_INTERVAL_MS,
    reconcile: async () => {
      const expired = await tickets.expire();
      const removed = await tickets.removeFinished();

      return {
        outcome: expired > 0 || removed > 0 ? 'changed' : 'unchanged',
        summary: `aborted ${String(expired)} expired send ticket(s), removed ${String(removed)} finished one(s)`,
      };
    },
  });
}
