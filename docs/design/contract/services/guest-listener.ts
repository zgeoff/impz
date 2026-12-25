// the guest's own loopback or a socket; port 0 and a null socket let the guest pick
export type ListenTarget = { readonly port: number } | { readonly socket: string | null };

// a listener in the guest, as the guest agent gives it to tunnels and to SSH
export interface GuestListener {
  readonly id: string;

  // where it listens: one of the two
  readonly port: number | null;
  readonly path: string | null;

  // each client that waits to be accepted; ends with the listener or its VM
  readonly clients: AsyncIterable<number>;
  readonly close: () => void;
}
