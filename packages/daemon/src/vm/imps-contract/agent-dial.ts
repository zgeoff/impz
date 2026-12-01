import type { Duplex } from 'node:stream';

// How code outside vm/ reaches the guest agent: one connection to a guest port.
export interface AgentDial {
  readonly connect: (port: number) => Promise<Duplex>;
}
