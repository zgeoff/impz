import { isDeepStrictEqual } from 'node:util';
import type { SlotAddress } from '../net/derive-slot-address';
import type { GuestLink, SlotLease } from './types';

export type ColdBootSetup = 'keep' | 'setup' | 'replace';

// What a cold boot does to its imp's slot. With namespaces on, a lease that holds another link
// than the boot's, or outside addresses the slot no longer has, such as those of an old IPv6
// prefix, is released first, so its drains run. With them off, the boot sets up as ever.
export function pickColdBootSetup(
  isNetnsOn: boolean,
  lease: Pick<SlotLease, 'attachment' | 'state' | 'link' | 'outsideIp' | 'outsideIp6'> | null,
  link: Readonly<GuestLink>,
  address: Pick<SlotAddress, 'guestIp' | 'guestIp6'>,
): ColdBootSetup {
  if (!isNetnsOn || lease === null) {
    return 'setup';
  }

  if (
    !isDeepStrictEqual(lease.link, link) ||
    lease.outsideIp !== address.guestIp ||
    lease.outsideIp6 !== address.guestIp6
  ) {
    return 'replace';
  }

  return lease.attachment.kind === 'netns' && lease.state === 'open' ? 'keep' : 'setup';
}
