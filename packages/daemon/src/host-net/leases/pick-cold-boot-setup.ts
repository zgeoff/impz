import { isDeepStrictEqual } from 'node:util';
import type { GuestLink, SlotLease } from './types';

export type ColdBootSetup = 'keep' | 'setup' | 'replace';

// What a cold boot does to its imp's slot. With namespaces on, a lease that holds another link
// than the boot's is released first, so its drains run. With them off, the boot sets up as ever.
export function pickColdBootSetup(
  isNetnsOn: boolean,
  lease: Pick<SlotLease, 'attachment' | 'state' | 'link'> | null,
  link: Readonly<GuestLink>,
): ColdBootSetup {
  if (!isNetnsOn || lease === null) {
    return 'setup';
  }

  if (!isDeepStrictEqual(lease.link, link)) {
    return 'replace';
  }

  return lease.attachment.kind === 'netns' && lease.state === 'open' ? 'keep' : 'setup';
}
