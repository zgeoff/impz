import type { Duplex } from 'node:stream';
import type { ImpID } from '../tables/types';

export interface UseRequest {
  // the opener's own name for the use, for whoever shows them; null counts nothing
  readonly countAs: string | null;

  // "wake" starts the imp if it has to, and "wait" waits for a change under way. "now" waits for
  // nothing: it answers BUSY during a change. Both refuse an imp that doesn't run with INVALID_STATE.
  readonly mode: 'wake' | 'wait' | 'now';
}

// opens one connection to a port of the guest
interface GuestDial {
  readonly connect: (port: number, signal?: AbortSignal) => Promise<Duplex>;
}

export interface OpenGuest {
  readonly id: ImpID;

  // the VM that the dial leads to
  readonly vmID: string;
  readonly dial: GuestDial;

  // null for an imp that ran already
  readonly wokeMs: number | null;

  // lets the count go, once
  readonly end: () => void;
}
