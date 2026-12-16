import type { Duplex } from 'node:stream';

// How code outside vm/ reaches the guest agent: one connection to a guest port. A caller that gives
// up on a connection aborts the signal, and the dial frees what it holds for that connection.
export interface AgentDial {
  readonly connect: (port: number, signal?: AbortSignal) => Promise<Duplex>;
}
