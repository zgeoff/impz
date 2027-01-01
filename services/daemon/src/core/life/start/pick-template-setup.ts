import { isDeepStrictEqual } from 'node:util';
import type { SlotAddress } from '../../drivers/network/derive-slot-address';
import type { GuestLink, SlotLease } from '../../drivers/network/slot-lease';

export type TemplateSetup = 'setup' | 'close' | 'replace';

// What a boot template's restore does to its imp's slot: it needs a `claiming` lease on the boot
// link in a namespace. A lease with that link closes, claiming or not, so the closed ruleset loads
// again after a close that failed past its row. Any other lease goes, and its drains run.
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

  return lease.state === 'retiring' ? 'replace' : 'close';
}
