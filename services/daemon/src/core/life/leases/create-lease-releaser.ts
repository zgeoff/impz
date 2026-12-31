import { defineReconciler } from '@impz/durable';
import type { ReconcilerDefinition } from '@impz/durable';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { SlotLeases } from './create-slot-leases';
import { releaseRetiringLeases } from './release-retiring-leases';

const RELEASE_INTERVAL_MS = 30_000;

// Retries each release that failed, such as when a part gave no answer in time. The slot stays
// taken until a retry succeeds.
export function createLeaseReleaser(
  network: Pick<SlotLeases, 'listRetiringLeases' | 'releaseSlot'>,
): ReconcilerDefinition<ImpTransaction> {
  return defineReconciler<ImpTransaction>({
    name: 'slot-lease-release',
    intervalMs: RELEASE_INTERVAL_MS,
    reconcile: async () => {
      const result = await releaseRetiringLeases(network);

      if (result.failures.length > 0) {
        throw new Error(result.failures.join('; '));
      }

      return {
        outcome: result.released > 0 ? 'changed' : 'unchanged',
        summary: `released ${String(result.released)} slot lease(s)`,
      };
    },
  });
}
