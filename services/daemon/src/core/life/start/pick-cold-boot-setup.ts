import { isDeepStrictEqual } from 'node:util';
import type { SlotAddress } from '../../drivers/network/derive-slot-address';
import type { GuestLink, SlotLease } from '../../drivers/network/slot-lease';

export type ColdBootSetup = 'keep' | 'setup' | 'replace';

// What a cold boot does to its imp's slot, as the networking doc says. A lease whose outside
// addresses are not the slot's, after a change of IMP_SUBNET or of the IPv6 prefix, is released
// first, so its drains run, with namespaces on or off. So is a claiming lease or another link.
export function pickColdBootSetup(
  isNetnsOn: boolean,
  lease: Pick<SlotLease, 'attachment' | 'state' | 'link' | 'outsideIp' | 'outsideIp6'> | null,
  link: Readonly<GuestLink>,
  address: Pick<SlotAddress, 'guestIp' | 'guestIp6'>,
): ColdBootSetup {
  if (lease === null) {
    return 'setup';
  }

  // a claiming lease is another guest's: a fresh guest takes its identity from its boot arguments
  if (lease.state === 'claiming') {
    return 'replace';
  }

  const hasOldAddress =
    lease.outsideIp !== address.guestIp || lease.outsideIp6 !== address.guestIp6;

  if (hasOldAddress || (isNetnsOn && !isDeepStrictEqual(lease.link, link))) {
    return 'replace';
  }

  return isNetnsOn && lease.attachment.kind === 'netns' && lease.state === 'open'
    ? 'keep'
    : 'setup';
}
