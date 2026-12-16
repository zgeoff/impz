import type { GuestLink } from '../../platform/db/slot-lease';

// Whether two links agree on the IPv4 side and the MACs. The IPv6 pair follows the host's prefix, so
// it is left out.
export function isSameIpv4Link(left: Readonly<GuestLink>, right: Readonly<GuestLink>): boolean {
  return (
    left.ip === right.ip &&
    left.gateway === right.gateway &&
    left.mac === right.mac &&
    left.gatewayMac === right.gatewayMac
  );
}
