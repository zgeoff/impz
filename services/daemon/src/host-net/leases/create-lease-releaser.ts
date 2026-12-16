import { defineReconciler } from '@impz/durable';
import type { ReconcilerDefinition } from '@impz/durable';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { HostTapGuestNetwork } from './create-host-tap-guest-network';
import { releaseRetiringLeases } from './release-retiring-leases';

const RELEASE_INTERVAL_MS = 30_000;

// retries each release that failed, such as a drain that took over its limit: the slot stays
// unusable until a retry succeeds
export function createLeaseReleaser(
  network: Pick<HostTapGuestNetwork, 'listRetiringLeases' | 'releaseSlot'>,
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
