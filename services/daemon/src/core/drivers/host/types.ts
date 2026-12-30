import type { ImpID } from '../../tables/types';

interface VmCounters {
  readonly cpuMs: number;
  readonly throttledMs: number;
  readonly receivedBytes: number;
  readonly sentBytes: number;
}

interface PoolMemory {
  readonly totalMib: number;
  readonly freeMib: number;
}

interface VmMemory {
  readonly ramMib: number;
  readonly poolMib: number;
}

export interface VmLimits {
  readonly memoryMib?: number;
  readonly cpuLimit: number | null;
  readonly cpuWeight: number;
}

export interface KernelFault {
  readonly vmIDs: readonly string[] | 'unknown';
}

export interface HostDriver {
  readonly readVmMemory: (vmID: string, how: 'cheap' | 'exact') => Promise<VmMemory | null>;

  readonly readHeadroomMib: () => number;
  readonly readUsage: (vmID: string) => Promise<VmCounters | null>;
  readonly readPoolMib: () => PoolMemory | null;
  readonly setLimits: (id: ImpID, limits: VmLimits) => Promise<void>;

  readonly capPoolMib:
    | ((impID: string, mib: number | null, vmID: string, isStart?: boolean) => boolean)
    | null;
  readonly readOomKills: (id: ImpID) => number | null;

  readonly readFlag: () => 'clear' | 'set' | 'unknown';
  readonly readBootID: () => string;

  readonly readKernelFault: () => KernelFault | null;
}
