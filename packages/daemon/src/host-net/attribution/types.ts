import type { Socket } from 'node:net';
import type { SlotLease } from '../leases/types';

// where a datagram, or a connection's flow, came from; a PROXY v2 header joins this for macOS
export interface DatagramSource {
  readonly address: string;
  readonly port: number;
}

// Reads leases from the guest network and never writes them.
export interface GuestAttribution {
  // an 'open' lease only: the caller drops input from any other lease, and from no lease
  readonly attributeConnection: (socket: Pick<Socket, 'remoteAddress'>) => SlotLease | null;
  readonly attributeDatagram: (source: Readonly<DatagramSource>) => SlotLease | null;
}
