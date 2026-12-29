import type { VmHandle } from './vm-handle';

export interface AdmissionRequest {
  readonly vmId: string;
  readonly id: string;
  readonly name: string | null;
  readonly priorityName?: string | undefined;
  readonly reserveMib: number;
  readonly memoryMib: number;

  // the memory a guest on 2 MiB pages may take from the host's hugetlb pool
  readonly hugePagesMib?: number;

  // for an elastic guest on the pool, what it holds or is about to: the charge in place of
  // hugePagesMib on a host that can cap the VM at it
  readonly elasticPoolMib?: number;

  // the guest's VM, where it has one already that impd does not count as awake: the pool pages it
  // holds come off its charge
  readonly handle?: VmHandle;
  readonly maySleepImps?: boolean;

  // work no caller waits on, which yields to every waiting foreground admission
  readonly isBackground?: boolean;
}

export interface RamAdmission {
  readonly admit: (request: AdmissionRequest) => Promise<void>;
  readonly release: (id: string) => void;

  // Keeps the cap and the charge of an elastic pool guest whose VM outlived its stop, until release.
  // False, with nothing kept, for any other guest. The handle takes the pages the VM holds off what
  // it may still claim.
  readonly holdPool: (request: PoolHoldRequest) => boolean;

  // raises an elastic pool guest's charge before something reads memory it was not charged for;
  // throws when the pool has no room
  readonly commitPool: (request: PoolCommitRequest) => Promise<void>;

  // sets an elastic pool guest's charge from what its VM reports
  readonly settlePool: (request: PoolSettleRequest) => Promise<void>;
}

export interface PoolHoldRequest {
  readonly id: string;
  readonly handle: VmHandle | null;

  // the charge of a guest with no promise, or null for one that is no elastic pool guest
  readonly wholeMib: number | null;
}

export interface PoolCommitRequest {
  readonly id: string;
  readonly name: string;
  readonly mib: number;
}

export interface PoolSettleRequest {
  readonly id: string;
  readonly handle: VmHandle;
  readonly baseMib: number;
  readonly pluggedMib: number;
  readonly requestedMib: number;
}
