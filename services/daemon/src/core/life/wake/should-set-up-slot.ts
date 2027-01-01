import type { SlotLease } from '../../drivers/network/slot-lease';

// Whether a wake or a cold boot sets its slot up. With namespaces on, impd built every namespace at
// start, so a wake or a boot sets up only a slot with no lease, and a lease that moves from a host
// tap to a namespace. With them off, it still recreates the tap that a container restart took.
export function shouldSetUpSlot(
  isNetnsOn: boolean,
  lease: Pick<SlotLease, 'attachment' | 'state'> | null,
): boolean {
  return !(isNetnsOn && lease?.attachment.kind === 'netns' && lease.state === 'open');
}
