import type { SlotAddress } from '../../drivers/network/derive-slot-address';
import type { SlotLease } from '../../drivers/network/slot-lease';

// With namespaces on, the guest's memory holds only the inside link, so a lease that an
// IMP_SUBNET change left behind moves to the slot's addresses. With them off, the memory holds the
// old address, and the wake boots cold before it gets here.
export function shouldReplaceWakeLease(
  isNetnsOn: boolean,
  lease: Pick<SlotLease, 'outsideIp' | 'outsideIp6'> | null,
  address: Pick<SlotAddress, 'guestIp' | 'guestIp6'>,
): boolean {
  return (
    isNetnsOn &&
    lease !== null &&
    (lease.outsideIp !== address.guestIp || lease.outsideIp6 !== address.guestIp6)
  );
}
