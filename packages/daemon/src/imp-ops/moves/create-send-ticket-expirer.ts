import { defineReconciler } from '@impz/durable';
import type { ReconcilerDefinition } from '@impz/durable';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { SendTickets } from './create-send-tickets';

const EXPIRE_INTERVAL_MS = 60_000;

// Records `aborted` for each send ticket past its expiry that has no outcome, and does what an
// abort does: the imp leaves `sending` and the set is released.
export function createSendTicketExpirer(
  tickets: Pick<SendTickets, 'expire'>,
): ReconcilerDefinition<ImpTransaction> {
  return defineReconciler<ImpTransaction>({
    name: 'send-ticket-expiry',
    intervalMs: EXPIRE_INTERVAL_MS,
    reconcile: async () => {
      const expired = await tickets.expire();

      return {
        outcome: expired > 0 ? 'changed' : 'unchanged',
        summary: `aborted ${String(expired)} expired send ticket(s)`,
      };
    },
  });
}
