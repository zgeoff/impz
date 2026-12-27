import type { ImpID, Json, SlotLease } from '../../tables/types';

export interface DeviceLease extends SlotLease {
  readonly attachment: Json;
  readonly guestLink: Json | null;
  readonly owner: { readonly uid: number; readonly gid: number } | null;
  readonly isRunning: boolean;
}

export interface SavedLease {
  readonly lease: DeviceLease;
  readonly state: 'open' | 'shut' | 'leaving';
}

export interface NetworkDriver {
  readonly restoreAll: (leases: readonly SavedLease[]) => Promise<void>;
  readonly buildLease: (leaseID: string, id: ImpID, slot: number) => SlotLease;
  readonly setUp: (lease: DeviceLease, state: 'open' | 'shut') => Promise<void>;
  readonly openLease: (lease: DeviceLease) => Promise<void>;
  readonly shutLease: (lease: DeviceLease) => Promise<void>;
  readonly removeDevice: (
    target: Pick<SlotLease, 'leaseID' | 'impID' | 'slot'>,
    current: SavedLease,
  ) => Promise<void>;
}

export type { ImpID } from '../../tables/types';
