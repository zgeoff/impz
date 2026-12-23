import type { ImpContext } from './imp-context';
import type { LockedImp } from './imp-lock';

// The lease's drains clear the slot's per-slot state. An imp that never booted holds no lease, and
// only the egress state of its slot is left to clear.
export async function releaseImpSlot(
  context: Pick<ImpContext, 'egress' | 'guestNetwork'>,
  imp: Pick<LockedImp, 'id' | 'slot'>,
): Promise<void> {
  const lease = await context.guestNetwork.readImpLease(imp.id);

  if (lease === null) {
    await context.egress.releaseSlot(imp.slot);

    return;
  }

  await context.guestNetwork.releaseSlot(lease);
}
