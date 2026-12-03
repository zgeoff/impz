import type { SlotAddress } from '../../host-net/net/derive-slot-address';
import type { GuestNic } from '../backends/firecracker/types';

// The NIC of a guest with no lease: the host tap that its slot's address names.
export function readHostTapNic(
  findAddress: (slot: number) => SlotAddress,
): (slot: number) => Promise<GuestNic> {
  return (slot) => Promise.resolve({ tap: findAddress(slot).tap, netns: null });
}
