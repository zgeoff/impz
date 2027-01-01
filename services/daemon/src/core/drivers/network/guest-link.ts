import type { GuestLink } from './slot-lease';

// The inside link of every guest cold-booted with namespaces on. Its boot args carry it, and the
// namespace maps it one to one to the slot's outside address.
export const GUEST_LINK: GuestLink = {
  ip: '10.0.0.2/30',
  gateway: '10.0.0.1',
  mac: '06:00:0a:00:00:02',
  gatewayMac: '06:00:0a:00:00:01',
  ip6: 'fd00:696d:70::2/64',
  gateway6: 'fd00:696d:70::1',
};
