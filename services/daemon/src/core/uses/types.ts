import type { Duplex } from 'node:stream';
import type { ImpID } from '../tables/types';

export interface UseRequest {
  // the opener's own name for the use, for whoever shows them
  readonly countAs: 'exec';

  // starts the imp if it has to
  readonly mode: 'wake';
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
