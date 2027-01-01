import type { VmHandle } from '../../core/drivers/vm/vm-handle';
import type { HostLoad } from '../../platform/process/read-host-load';
import type { CpuCgroups } from '../backends/firecracker/cpu-cgroups';
import type { HugePagePool } from '../backends/firecracker/read-huge-page-pool';
import type { KsmHostStats } from '../backends/firecracker/read-ksm-host-stats';
import type { VmRam } from '../backends/firecracker/read-vm-memory';
import type { MemoryLimit } from '../memory/memory-limit';

export type { HugePagePool } from '../backends/firecracker/read-huge-page-pool';
export type { KsmHostStats } from '../backends/firecracker/read-ksm-host-stats';
export type { VmRam } from '../backends/firecracker/read-vm-memory';

// null: the kernel's ksm_stat and the VM's smaps could not tell
export type GuestMerge = boolean | null;

export interface HugePageReaders {
  readonly readPool: () => HugePagePool | null;
  readonly readPoolAsync?: () => Promise<HugePagePool | null>;

  // the pool pages the VM holds, or null where they cannot be counted
  readonly readHugetlbMib: (handle: VmHandle) => Promise<number | null>;

  // the pool pages that the VM's process has mapped readable, held or not: the most that a full
  // snapshot can read; null where they cannot be told
  readonly readMappedMib: (handle: VmHandle) => Promise<number | null>;
}

// The limit on the pool pages charged to one VM's cgroup; null lifts it. Root in a guest can get past
// it. False where the host refused the limit, as it does one under what the VM holds.
export interface PoolCap {
  readonly setMib: (impId: string, mib: number | null, vmID?: string, isStart?: boolean) => boolean;

  // Whether the limit reaches a running VM: its process is in the imp's cgroup, and that cgroup was
  // charged for every pool page the VM holds. The kernel moves no charge with a process, so a VM
  // that joined later can hold pages the limit never counts.
  readonly probeCapped: (impId: string, handle: VmHandle) => Promise<boolean>;
}

export interface KsmReaders {
  readonly readProfitMib: (handle: VmHandle) => Promise<number>;
  readonly readHostStats: () => KsmHostStats | null | Promise<KsmHostStats | null>;
  readonly checkGuestMerge: (handle: VmHandle) => Promise<GuestMerge>;
}

// Every reading of the host that code outside vm/ takes: RAM, CPU and load. A reading that only
// some hosts have is null on the others, and a caller checks for null before it reads.
export interface HostResources {
  readonly setLimits?: (
    impID: string,
    vmID: string,
    cpu: Parameters<CpuCgroups['apply']>[1],
  ) => Promise<void>;
  readonly readUsage?: (
    vmID: string,
    impID: string,
    readNetwork: () => { readonly rxBytes: number; readonly txBytes: number } | null,
  ) => Promise<{
    readonly cpuMs: number;
    readonly throttledMs: number;
    readonly source: 'cgroup' | 'ticks';
    readonly network: { readonly rxBytes: number; readonly txBytes: number } | null;
  } | null>;
  readonly readVmRam: (handle: VmHandle) => Promise<VmRam | null>;
  readonly readResidentRam: (handle: VmHandle) => Promise<VmRam | null>;
  readonly readUnsharedRamMib: (handle: VmHandle) => Promise<number | null>;

  // What the resource sampler shows as resident: Rss, which counts the mapped memory file, beside
  // the RAM the VM owns. Both come from one read of the VM.
  readonly readVmMemory: (handle: VmHandle) => Promise<VmMemory>;

  // 100 a second
  readonly readCpuTicks: (handle: VmHandle) => Promise<number | null>;
  readonly readHeadroomMib: (handles: readonly VmHandle[]) => Promise<number>;
  readonly readCpuInfo: () => string | Promise<string>;
  readonly readKernel: () => string;
  readonly hostCpus: number;
  readonly cgroups: CpuCgroups | null;
  readonly memoryLimit: MemoryLimit | null;

  // null on a host with no hugetlb cgroup controller
  readonly poolCap: PoolCap | null;
  readonly hostLoad: { readonly read: () => HostLoad } | null;
  readonly threads: {
    readonly readThreadIds: (handle: VmHandle) => Promise<readonly number[]>;
  } | null;
  readonly hugePages: HugePageReaders | null;
  readonly ksm: KsmReaders | null;
}

export interface VmMemory {
  readonly ramMib: number | null;
  readonly rssMib: number | null;
}
