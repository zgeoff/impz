import type { ImpID, Json, SlotLease } from '@impz/daemon/host/core/types';

// a row of "slot_leases", which the core alone writes
export interface SavedLease {
  readonly lease: SlotLease;

  // leaving: the device is gone or going, and a part has still to let the slot go
  readonly state: 'open' | 'shut' | 'leaving';
}

export interface NetworkDriver {
  // what the host had before impd stopped, from the rows that the core kept
  readonly restoreAll: (leases: readonly SavedLease[]) => Promise<void>;

  // the addresses that a slot has on this host; pure, and stores nothing
  readonly buildLease: (leaseID: string, id: ImpID, slot: number) => SlotLease;

  // The device. "guestLink" comes from the notes of saved memory, whose guest already has its end.
  readonly setUp: (
    lease: SlotLease,
    state: 'open' | 'shut',
    guestLink: Json | null,
  ) => Promise<void>;
  readonly openLease: (lease: SlotLease) => Promise<void>;
  readonly shutLease: (lease: SlotLease) => Promise<void>;
  readonly removeDevice: (lease: SlotLease) => Promise<void>;
}
