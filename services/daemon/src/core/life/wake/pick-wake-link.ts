import { buildHostTapLink } from '../../drivers/network/build-host-tap-link';
import type { SlotAddress } from '../../drivers/network/derive-slot-address';
import type { GuestLink } from '../../drivers/network/slot-lease';

// The link that a wake sets its slot up with: the one its guest's memory holds. A lease has it, and
// so does the imp's row once its lease is gone. An imp from before leases has only its host tap.
export function pickWakeLink(
  lease: Readonly<{ link: GuestLink }> | null,
  storedLink: Readonly<GuestLink> | null,
  address: Readonly<SlotAddress>,
): GuestLink {
  return lease?.link ?? storedLink ?? buildHostTapLink(address);
}
