import type { SlotLease } from '../../drivers/network/slot-lease';

// impd with namespaces off cannot run a guest that holds one: its NIC lives in the namespace.
export function pickNetnsRefusal(
  isNetnsOn: boolean,
  leases: readonly Pick<SlotLease, 'slot' | 'attachment'>[],
): string | null {
  if (isNetnsOn) {
    return null;
  }

  const held = leases.filter((lease) => lease.attachment.kind === 'netns');

  if (held.length === 0) {
    return null;
  }

  const slots = held.map((lease) => String(lease.slot)).join(', ');

  return `IMP_GUEST_NETNS is false, but the guests in slot ${slots} hold a network namespace; set IMP_GUEST_NETNS=true, or destroy those imps`;
}
