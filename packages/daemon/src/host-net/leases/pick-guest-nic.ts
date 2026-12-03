import type { SlotLease } from './types';

interface GuestNic {
  readonly tap: string;
  readonly netns: string | null;
}

// What a guest's NIC attaches to: the tap or the namespace of its slot's lease. A slot without a
// lease has the host tap that its address names.
export function pickGuestNic(lease: SlotLease | null, hostTap: string): GuestNic {
  if (lease?.attachment.kind === 'netns') {
    return { tap: lease.attachment.tap, netns: lease.attachment.netns };
  }

  return {
    tap: lease?.attachment.kind === 'host-tap' ? lease.attachment.tap : hostTap,
    netns: null,
  };
}
