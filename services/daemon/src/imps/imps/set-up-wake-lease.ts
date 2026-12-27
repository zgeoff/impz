import type { HeldRecord } from '../../core/turns/types';
import { pickWakeLink } from '../../host-net/leases/pick-wake-link';
import { shouldReplaceWakeLease } from '../../host-net/leases/should-replace-wake-lease';
import { shouldSetUpSlot } from '../../host-net/leases/should-set-up-slot';
import { updateImpAddress } from '../../platform/db/list-imps';
import { readGuestLink } from '../../platform/db/read-guest-link';
import type { SlotLease } from '../../platform/db/slot-lease';
import type { ImpContext } from './imp-context';

// Makes the imp's slot ready for a wake and returns the lease that the wake's VM attaches to.
export async function setUpWakeLease(
  context: ImpContext,
  imp: HeldRecord,
  state: 'open' | 'claiming' = 'open',
): Promise<SlotLease> {
  // A container restart takes the taps with it.
  await context.egress.requireImp(imp.id);

  const isNetnsOn = context.config.guestNetns !== null;
  const address = context.findAddress(imp.slot);

  const lease = await context.guestNetwork.readImpLease(imp.id);

  // a fork's first wake never attaches to an open lease; any other wake keeps the lease it finds
  const isStale = state === 'claiming' && lease !== null && lease.state !== state;
  const isReplaced = shouldReplaceWakeLease(isNetnsOn, lease, address) || isStale;

  if (isReplaced && lease !== null) {
    await context.guestNetwork.releaseSlot(lease);
  }

  // The host's egress rules read the row's address, which a changed IMP_SUBNET left behind.
  const hasOldAddress = imp.ip !== address.guestIp;

  if (hasOldAddress) {
    await updateImpAddress(context.db, imp.id, address.guestIp);
  }

  const keptLease = isReplaced ? null : lease;

  // The drains clear the slot's egress rules, so the slot's firewall goes up again. A slot with
  // no lease may be one whose earlier wake released it and failed before this write.
  if (keptLease === null || hasOldAddress) {
    await context.egress.addSlot(imp.slot);
  }

  if (
    keptLease !== null &&
    !shouldSetUpSlot(isNetnsOn, keptLease) &&
    context.guestNetwork.findLease({ leaseId: keptLease.leaseId }) !== null
  ) {
    return keptLease;
  }

  // The released lease's link is the one the guest's memory holds, and the row keeps it.
  const storedLink = await readGuestLink(context.db, imp.id);

  return context.guestNetwork.setupSlot({
    slot: imp.slot,
    impId: imp.id,
    link: pickWakeLink(keptLease, storedLink, address),
    state,
  });
}
