import type { GuestLink } from '../../platform/db/slot-lease';
import { isSameIpv4Link } from './is-same-ipv4-link';

// The version of a move's header. One that carries a link other than the slot's host tap link is
// version 2, which a target from before that link refuses, because it would drop the link and wake
// the guest on the wrong one.
export function pickMoveHeaderVersion(
  link: Readonly<GuestLink> | null,
  hostTapLink: Readonly<GuestLink>,
): 1 | 2 {
  return link === null || isSameIpv4Link(link, hostTapLink) ? 1 : 2;
}
