import type { ImpID } from '@impz/daemon/host/core/types';
import type { PoolMemory, VmCounters } from './imps';

export interface VmMemory {
  readonly ramMib: number;
  readonly poolMib: number;
}

export interface VmLimits {
  readonly memoryMib?: number;
  readonly cpuLimit: number | null;
  readonly cpuWeight: number;
}

// a fault in the host's own kernel, since the host booted
export interface KernelFault {
  // the VMs whose threads it killed; "unknown" when the log doesn't say
  readonly vmIDs: readonly string[] | 'unknown';
}

export interface HostDriver {
  // cheap: for a tick. exact: leaves out the pages that VMs share. null when the VM is gone.
  readonly readVmMemory: (vmID: string, how: 'cheap' | 'exact') => Promise<VmMemory | null>;

  // what merged pages would cost if they came apart
  readonly readHeadroomMib: () => number;
  readonly readUsage: (vmID: string) => Promise<VmCounters | null>;
  readonly readPoolMib: () => PoolMemory | null;
  readonly setLimits: (id: ImpID, limits: VmLimits) => Promise<void>;

  // false when the pages can't be had; null on a host with no pool
  readonly capPoolMib: ((vmID: string, mib: number) => Promise<boolean>) | null;
  readonly readOomKills: (id: ImpID) => number | null;

  // another ID after each boot of the host
  readonly readBootID: () => string;

  // From memory, at once, since a writer asks it inside a commit. The driver looks every 5 s: the
  // owner of a killed thread can be found only while its VM lives.
  readonly readKernelFault: () => KernelFault | null;
}
