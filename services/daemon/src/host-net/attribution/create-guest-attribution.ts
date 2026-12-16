import type { GuestNetwork } from '../leases/types';
import { readSourceAddress } from './read-source-address';
import type { GuestAttribution } from './types';

// On Linux, the source address of a guest's traffic is its slot's outside address: the namespace
// drops a frame with another source, and the host drops a packet from a veth with one. The guest
// network is read when the source arrives, so a lease that is not open yet, or no more, gets none.
export function createGuestAttribution(
  readNetwork: () => Pick<GuestNetwork, 'findLease'> | null,
): GuestAttribution {
  const attribute = (text: string | undefined) => {
    const address = readSourceAddress(text ?? '');

    return address === null ? null : (readNetwork()?.findLease({ outsideIp: address }) ?? null);
  };

  return {
    attributeConnection: (socket) => attribute(socket.remoteAddress),
    attributeDatagram: (source) => attribute(source.address),
  };
}
