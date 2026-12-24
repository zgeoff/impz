import type { GuestAddress } from './imps';
import type { ImpID, Json, SlotLease } from './types';

export interface NetworkDriver {
  readonly restoreAll: () => Promise<void>;

  // the lease that this imp has, or a new one, shut and with no device yet
  readonly recordLease: (id: ImpID, slot: number) => Promise<SlotLease>;

  // The device. "guestLink" comes from the notes of saved memory, whose guest already has its end.
  readonly setUp: (
    lease: SlotLease,
    state: 'open' | 'shut',
    guestLink: Json | null,
  ) => Promise<void>;
  readonly openLease: (lease: SlotLease) => Promise<void>;
  readonly shutLease: (lease: SlotLease) => Promise<void>;
  readonly removeDevice: (lease: SlotLease) => Promise<void>;

  // by address only while it is open
  readonly findLease: (of: ImpID | GuestAddress) => SlotLease | null;
}
