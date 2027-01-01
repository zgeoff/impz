import type { SlotLease } from '../../drivers/network/slot-lease';

// With namespaces on, impd built every namespace at start, so a wake sets up only a slot with no
// open lease, and a lease that moves from a host tap to a namespace. With them off, it still
// recreates the tap that a container restart took.
export function shouldSetUpSlot(
  isNetnsOn: boolean,
  lease: Pick<SlotLease, 'attachment' | 'state'> | null,
): boolean {
  return !(isNetnsOn && lease?.attachment.kind === 'netns' && lease.state === 'open');
}
