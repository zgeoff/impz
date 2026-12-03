import { isDeepStrictEqual } from 'node:util';
import type { SlotAddress } from '../net/derive-slot-address';
import type { GuestLink, SlotLease } from './types';

export type ColdBootSetup = 'keep' | 'setup' | 'replace';

// What a cold boot does to its imp's slot, as the networking doc says. A lease whose IPv4 outside
// address is not the slot's stays, because the imp's row and the host's egress rules keep it.
export function pickColdBootSetup(
  isNetnsOn: boolean,
  lease: Pick<SlotLease, 'attachment' | 'state' | 'link' | 'outsideIp' | 'outsideIp6'> | null,
  link: Readonly<GuestLink>,
  address: Pick<SlotAddress, 'guestIp' | 'guestIp6'>,
): ColdBootSetup {
  if (!isNetnsOn || lease === null) {
    return 'setup';
  }

  // Another IPv4 address gives another IPv6 one, so the prefix is compared only on the same IPv4.
  const hasOldPrefix = lease.outsideIp === address.guestIp && lease.outsideIp6 !== address.guestIp6;

  if (!isDeepStrictEqual(lease.link, link) || hasOldPrefix) {
    return 'replace';
  }

  return lease.attachment.kind === 'netns' && lease.state === 'open' ? 'keep' : 'setup';
}
