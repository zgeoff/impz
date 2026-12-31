import type { Duplex } from 'node:stream';
import type { ImpID } from '../tables/types';

// "wake" starts the imp if it has to. "wait" waits for a change under way, and is refused when the
// imp doesn't run after it.
export interface UseRequest {
  // the opener's own name for the use, for whoever shows them; null counts nothing
  readonly countAs: 'exec' | 'ssh' | null;
  readonly mode: 'wake' | 'wait';
}

// opens one connection to a port of the guest
interface GuestDial {
  readonly connect: (port: number, signal?: AbortSignal) => Promise<Duplex>;
}

export interface OpenGuest {
  readonly id: ImpID;
  readonly dial: GuestDial;

  // lets the count go, once
  readonly end: () => void;
}
