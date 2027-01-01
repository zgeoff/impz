import { parseIpv4 } from '@impz/shared/addresses/parse-ipv4';
import type { Subnet } from '@impz/shared/addresses/parse-ipv4';
import { countSlots, deriveSlotAddress } from '../../core/drivers/network/derive-slot-address';

// the slot whose guest has the address, or null when no slot of the subnet gives it to a guest
export function findGuestSlot(address: string, subnet: Subnet): number | null {
  const ip = parseIpv4(address, true);

  if (ip === null) {
    return null;
  }

  const slotSize = 2 ** (32 - subnet.prefixLength) / countSlots(subnet);
  const slot = Math.floor((ip - subnet.network) / slotSize);

  if (slot < 0 || slot >= countSlots(subnet)) {
    return null;
  }

  const slotAddress = deriveSlotAddress(slot, { subnet, portBase: 0 });

  return parseIpv4(slotAddress.guestIp) === ip ? slot : null;
}
