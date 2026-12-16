import { buildHostTapLink } from '../../host-net/leases/build-host-tap-link';
import { GUEST_LINK } from '../../host-net/leases/guest-link';
import type { SlotAddress } from '../../host-net/net/derive-slot-address';
import type { GuestLink } from '../../platform/db/slot-lease';
import { isSameIpv4Link } from './is-same-ipv4-link';

// The inside link that this host gives a received guest, which it derives for the slot itself: the
// link that a header names is only matched with the two that a guest can hold, and never stored.
// Null means the header names none, and the wake uses the slot's host tap link.
export function pickDerivedWarmLink(
  named: Readonly<GuestLink> | null,
  address: Readonly<SlotAddress>,
): { readonly link: GuestLink | null } | { readonly refusal: string } {
  if (named === null) {
    return { link: null };
  }

  if (isSameIpv4Link(named, GUEST_LINK)) {
    return { link: GUEST_LINK };
  }

  const hostTapLink = buildHostTapLink(address);

  if (isSameIpv4Link(named, hostTapLink)) {
    return { link: hostTapLink };
  }

  return {
    refusal: `its guest's link ${named.ip} is not a link that this host derives for slot ${address.tap}`,
  };
}
