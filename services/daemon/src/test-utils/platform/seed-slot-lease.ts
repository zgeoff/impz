import { writeLeaseState } from '../../core/life/leases/write-lease-state';
import { writeSlotLease } from '../../core/life/leases/write-slot-lease';
import { buildMockSlotLease } from '../host-net/build-mock-slot-lease';
import type { SeedDeps } from './types';

// The lease of an imp on a slot, in the state a release leaves it in when it fails.
export async function seedSlotLease(
  deps: SeedDeps,
  lease: Readonly<{ slot: number; state: 'open' | 'retiring' }>,
): Promise<void> {
  const mock = buildMockSlotLease({
    slot: lease.slot,
    impId: `imp-${String(lease.slot)}`,
    leaseId: `lease-${String(lease.slot)}`,
    attachment: { kind: 'host-tap', tap: `imp${String(lease.slot)}` },
  });

  await deps.db.transaction().execute(async (trx) => {
    await writeSlotLease(trx, mock);
    await writeLeaseState(trx, mock.leaseId, lease.state);
  });
}
