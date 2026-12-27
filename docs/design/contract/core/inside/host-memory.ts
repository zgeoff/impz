import type { Imp } from '@impz/daemon/host/core/imp';
import type { Refused } from '@impz/daemon/host/core/refused';
import type { ImpID, Stop } from '@impz/daemon/host/core/types';
import type { HostDriver } from '../host-driver';
import type { Imps } from '../imps';
import type { ImpStatus } from './decide-imp-change';

export interface MemoryAsk {
  // null for a boot template
  readonly impID: ImpID | null;
  readonly vmID: string;

  // what the priority patterns are matched with; null for a boot template
  readonly name: string | null;
  readonly why: 'boot' | 'wake' | 'recover' | 'grow' | 'template';

  // counted until the host has measured the VM
  readonly nowMib: number;

  // refused at once when this is over the budget
  readonly mostMib: number;
  readonly pages: 'host' | 'huge';
}

export interface MemoryGrant {
  // the VM never came to be, or the grow was not sent
  readonly end: () => void;
}

export interface FoundCharge {
  readonly vmID: string;

  // null for a VM that no row names
  readonly imp: Imp | null;
}

// what grants memory can only try things on another imp, and never waits for a turn or for memory
export interface MemoryDeps {
  // "ifUnused"; null when it sleeps. DISK_FULL when there is no room for its memory.
  readonly trySleep: (id: ImpID) => Promise<Refused | null>;

  // asks idle elastic guests for the memory that they don't use
  readonly tryUnplug: (ids: readonly ImpID[]) => Promise<void>;
  readonly listImps: Imps['listImps'];
  readonly host: HostDriver;
}

export interface HostMemory {
  // An ask for a VM that is charged already replaces its charge. It never adds a second one.
  readonly ask: (ask: MemoryAsk, signal: Stop) => Promise<MemoryGrant | Refused>;

  // The core's one writer of an imp's status calls this after each commit. It ends the charge of a VM
  // that "before" names and "after" doesn't.
  readonly follow: (before: ImpStatus | null, after: ImpStatus | null) => void;

  // Before a snapshot that reads more than the VM holds, and after a plug or an unplug has settled.
  // Neither enters the queue.
  readonly raisePool: (vmID: string, mib: number) => Promise<Refused | null>;
  readonly settlePool: (vmID: string, mib: number) => Promise<void>;

  // from what runs on this host, before any cut work goes on
  readonly rebuild: (vms: readonly FoundCharge[]) => Promise<void>;
}

export type Candidate = Pick<Imp, 'id' | 'lastActiveAtMs' | 'memoryMib'>;

// who sleeps next, and why not
export type PickVictim = (
  imps: readonly Candidate[],
  passed: ReadonlySet<ImpID>,
  wantedMib: number,
) => ImpID | 'enough' | 'nobody';
