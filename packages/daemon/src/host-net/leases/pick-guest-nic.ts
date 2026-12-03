import { match } from 'ts-pattern';
import type { SlotLease } from './types';

interface GuestNic {
  readonly tap: string;
  readonly netns: string | null;
}

// What a guest's NIC attaches to: the tap or the namespace of its slot's lease. A slot without a
// lease has the host tap that its address names.
export function pickGuestNic(lease: SlotLease | null, hostTap: string): GuestNic {
  if (lease === null) {
    return { tap: hostTap, netns: null };
  }

  return match(lease.attachment)
    .with({ kind: 'netns' }, (attachment) => ({ tap: attachment.tap, netns: attachment.netns }))
    .with({ kind: 'host-tap' }, (attachment) => ({ tap: attachment.tap, netns: null }))
    .with({ kind: 'datagram' }, () => {
      throw new Error('a datagram lease has no NIC on Linux');
    })
    .exhaustive();
}
