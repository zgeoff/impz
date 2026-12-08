import { isDeepStrictEqual } from 'node:util';
import type { SlotAddress } from '../net/derive-slot-address';
import type { GuestLink, SlotLease } from './types';

export type TemplateSetup = 'setup' | 'keep' | 'close' | 'replace';

// What a boot template's restore does to its imp's slot. The restore needs a `claiming` lease on
// the boot link in a namespace. A lease that is open with the same link, such as a stopped imp's
// own, closes, so the imp keeps its namespace; any other lease goes, and its drains run.
export function pickTemplateSetup(
  lease: Pick<SlotLease, 'attachment' | 'state' | 'link' | 'outsideIp' | 'outsideIp6'> | null,
  link: Readonly<GuestLink>,
  address: Pick<SlotAddress, 'guestIp' | 'guestIp6'>,
): TemplateSetup {
  if (lease === null) {
    return 'setup';
  }

  const hasOldAddress =
    lease.outsideIp !== address.guestIp || lease.outsideIp6 !== address.guestIp6;

  if (hasOldAddress || lease.attachment.kind !== 'netns' || !isDeepStrictEqual(lease.link, link)) {
    return 'replace';
  }

  if (lease.state === 'claiming') {
    return 'keep';
  }

  return lease.state === 'open' ? 'close' : 'replace';
}
