import invariant from 'tiny-invariant';
import type { SlotLease } from '../../drivers/network/slot-lease';

// A start names the lease of the placement it asks for; any other lease is a bug.
export function requireLeasePlacement(
  placement: Readonly<{ impId: string; slot: number }>,
  lease: Readonly<SlotLease>,
): void {
  invariant(
    lease.impId === placement.impId && lease.slot === placement.slot,
    `the lease ${lease.leaseId} is not imp ${placement.impId}'s at slot ${placement.slot}`,
  );
}
