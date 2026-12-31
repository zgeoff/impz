import { getErrorMessage } from '@impz/shared';
import type { SlotLeases } from './create-slot-leases';

export interface RetiringReleases {
  readonly released: number;
  readonly failures: readonly string[];
}

// Finishes each release that a restart or a failed drain left half done. A lease whose release
// fails stays retiring, and its slot stays taken.
export async function releaseRetiringLeases(
  network: Pick<SlotLeases, 'listRetiringLeases' | 'releaseSlot'>,
): Promise<RetiringReleases> {
  const failures: string[] = [];
  let released = 0;

  for (const lease of await network.listRetiringLeases()) {
    try {
      await network.releaseSlot(lease);

      released += 1;
    } catch (error) {
      failures.push(`slot ${String(lease.slot)}: ${getErrorMessage(error)}`);
    }
  }

  return { released, failures };
}
