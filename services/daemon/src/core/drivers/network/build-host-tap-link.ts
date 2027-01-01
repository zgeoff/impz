import { GATEWAY_IP6 } from './derive-guest-ip6';
import type { SlotAddress } from './derive-slot-address';
import type { GuestLink } from './slot-lease';

// The link a guest has on its host tap: the one its boot args and its saved memory carry.
export function buildHostTapLink(address: Readonly<SlotAddress>): GuestLink {
  return {
    ip: `${address.guestIp}/${String(address.prefixLength)}`,
    gateway: address.hostIp,
    mac: address.guestMac,
    gatewayMac: address.hostMac,
    ip6: address.guestIp6 === null ? null : `${address.guestIp6}/128`,
    gateway6: address.guestIp6 === null ? null : GATEWAY_IP6,
  };
}
