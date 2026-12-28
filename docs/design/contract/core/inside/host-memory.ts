import type { Imp } from '@impz/daemon/host/core/imp';
import type { Refused } from '@impz/daemon/host/core/refused';
import type { ImpID, Stop } from '@impz/daemon/host/core/types';
import type { HostDriver } from '../host-driver';
import type { Imps } from '../imps';
import type { ImpStatus } from './decide-imp-change';

interface MemoryRequest {
  // null for a boot template
  readonly impID: ImpID | null;
  readonly vmID: string;

  // what the priority patterns are matched with; null for a boot template
  readonly name: string | null;
  readonly why: 'boot' | 'wake' | 'recover' | 'grow' | 'template';

  // A grow adds this to current usage. A start reserves this much.
  readonly nowMib: number;

  // refused at once when this is over the budget
  readonly mostMib: number;
}

type MemoryPages =
  | { readonly pages: 'host' }

  // Charge the full region unless the host enforces the smaller commitment.
  | { readonly pages: 'huge'; readonly wholeMib: number; readonly cappedMib: number | null };

export type MemoryAsk = MemoryRequest & MemoryPages;

export interface MemoryGrant {
  // The VM never launched, the plug was never sent, or readback ruled it out.
  readonly end: () => void;

  // The plug succeeded or may have landed. Allow fresh readings to settle this grant.
  readonly keepGrow: () => void;
}

export type FoundCharge = MemoryPages & {
  readonly vmID: string;
  readonly imp: Imp | null;

  // The RAM to count at startup, including any required fallback for this VM.
  readonly ramMib: number;
};

export interface AdoptedIdentity {
  readonly previousVMID: string;
  readonly vmID: string;
}

export interface PoolReading {
  readonly baseMib: number;
  readonly pluggedMib: number;
  readonly requestedMib: number;

  // null unless the cap covers this VM and every page it holds
  readonly heldMib: number | null;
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

  // The core's one writer of an imp's status calls this after each commit.
  readonly follow: (before: ImpStatus | null, after: ImpStatus | null) => void;

  // The VM driver's verified change of ID. Ignore a repeated observation.
  readonly observeAdoption: (change: AdoptedIdentity) => void;

  // Proven exit without a row change. A stale or repeated report cannot end another charge.
  readonly observeExit: (vmID: string) => void;

  // Neither enters the queue. Start a reading before sampling the VM. Its result applies
  // only if the commitment has not changed since then and no grow was pending.
  readonly raisePool: (vmID: string, mib: number) => Promise<Refused | null>;
  readonly beginPoolReading: (vmID: string) => (reading: PoolReading) => Promise<void>;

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
