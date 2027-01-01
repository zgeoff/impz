import { match } from 'ts-pattern';
import type { SlotLease } from './slot-lease';

interface GuestNic {
  readonly tap: string;
  readonly netns: string | null;
}

// What a guest's NIC attaches to: the tap or the namespace of its slot's lease.
export function pickGuestNic(lease: Pick<SlotLease, 'attachment'>): GuestNic {
  return match(lease.attachment)
    .with({ kind: 'netns' }, (attachment) => ({ tap: attachment.tap, netns: attachment.netns }))
    .with({ kind: 'host-tap' }, (attachment) => ({ tap: attachment.tap, netns: null }))
    .with({ kind: 'datagram' }, () => {
      throw new Error('a datagram lease has no NIC on Linux');
    })
    .exhaustive();
}
