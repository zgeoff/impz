import type { GuestLink } from '../../platform/db/slot-lease';

// Why a target cannot take a guest that holds this link, or null when it can. A guest on any link
// but the target's own host tap link needs a namespace to answer on it. The IPv6 pair is left out
// of the comparison, because it follows the host's prefix.
export function pickWarmLinkRefusal(
  link: Readonly<GuestLink> | null,
  isNetnsOn: boolean,
  hostTapLink: Readonly<GuestLink>,
): string | null {
  if (link === null || isNetnsOn || isSameIpv4Link(link, hostTapLink)) {
    return null;
  }

  return `its guest is on the link ${link.ip}, which needs network namespaces; set IMP_GUEST_NETNS on this host`;
}

function isSameIpv4Link(left: Readonly<GuestLink>, right: Readonly<GuestLink>): boolean {
  return (
    left.ip === right.ip &&
    left.gateway === right.gateway &&
    left.mac === right.mac &&
    left.gatewayMac === right.gatewayMac
  );
}
