import { pickStepLease } from '../../core/life/leases/pick-step-lease';
import type { SlotLease } from '../../platform/db/slot-lease';

interface OpenWake {
  readonly impId: string;
  readonly slot: number;
  readonly leaseId: string | null;
}

// The open leases that the open wakes attach their VMs to. A wake whose lease is gone, retiring or
// another imp's is left out: its step fails on the lease by itself.
export function collectWakeLeases(
  wakes: readonly OpenWake[],
  leases: readonly SlotLease[],
): SlotLease[] {
  return wakes.flatMap((wake) => {
    const held = leases.find((lease) =>
      wake.leaseId === null ? lease.slot === wake.slot : lease.leaseId === wake.leaseId,
    );

    const pick = pickStepLease(wake, held ?? null);

    return pick.kind === 'use' && pick.lease.state === 'open' ? [pick.lease] : [];
  });
}
