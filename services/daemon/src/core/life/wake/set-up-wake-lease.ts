import { pickWakeLink } from '../../../host-net/leases/pick-wake-link';
import { shouldReplaceWakeLease } from '../../../host-net/leases/should-replace-wake-lease';
import { shouldSetUpSlot } from '../../../host-net/leases/should-set-up-slot';
import { updateImpAddress } from '../../../platform/db/list-imps';
import { readGuestLink } from '../../../platform/db/read-guest-link';
import type { SlotLease } from '../../../platform/db/slot-lease';
import type { HeldRecord } from '../../turns/types';
import type { WakesDependencies } from './types';

// Makes the imp's slot ready for a wake and returns the lease that the wake's VM attaches to.
export async function setUpWakeLease(
  deps: Readonly<
    Pick<WakesDependencies, 'db' | 'findAddress' | 'guestNetwork'> & {
      config: Pick<WakesDependencies['config'], 'guestNetns'>;
    }
  >,
  imp: HeldRecord,
  state: 'open' | 'claiming',
): Promise<SlotLease> {
  const isNetnsOn = deps.config.guestNetns !== null;
  const address = deps.findAddress(imp.slot);

  const lease = await deps.guestNetwork.readImpLease(imp.id);

  // a fork's first wake never attaches to an open lease; any other wake keeps the lease it finds
  const isStale = state === 'claiming' && lease !== null && lease.state !== state;
  const isReplaced = shouldReplaceWakeLease(isNetnsOn, lease, address) || isStale;

  if (isReplaced && lease !== null) {
    await deps.guestNetwork.releaseSlot(lease);
  }

  // The host's egress rules read the row's address, which a changed IMP_SUBNET left behind.
  if (imp.ip !== address.guestIp) {
    await updateImpAddress(deps.db, imp.id, address.guestIp);
  }

  const keptLease = isReplaced ? null : lease;

  if (
    keptLease !== null &&
    !shouldSetUpSlot(isNetnsOn, keptLease) &&
    deps.guestNetwork.findLease({ leaseId: keptLease.leaseId }) !== null
  ) {
    return keptLease;
  }

  // The released lease's link is the one the guest's memory holds, and the row keeps it.
  const storedLink = await readGuestLink(deps.db, imp.id);

  return deps.guestNetwork.setupSlot({
    slot: imp.slot,
    impId: imp.id,
    link: pickWakeLink(keptLease, storedLink, address),
    state,
  });
}
