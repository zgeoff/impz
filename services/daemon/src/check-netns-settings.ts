import { isNamespaceLinkOverlap } from './core/drivers/network/derive-slot-address';
import type { Subnet } from './core/drivers/network/derive-slot-address';

interface NetnsSettings {
  readonly IMP_SUBNET: string;
  readonly IMP_BROKER_PORT: number;
  readonly IMP_HOST_TCP_PORTS: readonly number[];
}

// A guest in a namespace reaches the broker and the host's listeners at 169.254.0.1, outside the
// guests' subnet, where the host's resolver rule redirects every connection to port 53.
export function checkNetnsSettings(parsed: Readonly<NetnsSettings>, subnet: Subnet): void {
  if (isNamespaceLinkOverlap(subnet)) {
    throw new Error(
      `IMP_SUBNET ${parsed.IMP_SUBNET} holds 169.254.0.1 or 169.254.0.2, which the veth of a guest's namespace uses`,
    );
  }

  if (parsed.IMP_BROKER_PORT === 53) {
    throw new Error('IMP_GUEST_NETNS=true cannot use port 53 for IMP_BROKER_PORT');
  }

  if (parsed.IMP_HOST_TCP_PORTS.includes(53)) {
    throw new Error('IMP_GUEST_NETNS=true cannot open port 53 in IMP_HOST_TCP_PORTS');
  }
}
