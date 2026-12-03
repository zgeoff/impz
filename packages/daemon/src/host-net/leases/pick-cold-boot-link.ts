import type { SlotAddress } from '../net/derive-slot-address';
import { buildHostTapLink } from './build-host-tap-link';
import { GUEST_LINK } from './guest-link';
import type { GuestLink } from './types';

// The inside link that a cold boot gives its guest: the same one for every guest with namespaces
// on, and the slot's host tap link with them off.
export function pickColdBootLink(
  isNetnsOn: boolean,
  hasIpv6: boolean,
  address: Readonly<SlotAddress>,
): GuestLink {
  if (!isNetnsOn) {
    return buildHostTapLink(address);
  }

  return hasIpv6 ? GUEST_LINK : { ...GUEST_LINK, ip6: null, gateway6: null };
}
