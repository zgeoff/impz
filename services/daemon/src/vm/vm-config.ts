import type { GuestArch } from '@impz/api';
import type { HostNetConfig } from '../host-net/host-net-config';

export type StorageBackendKind = 'xfs' | 'zfs';

export type WatchdogAction = 'report' | 'restart' | 'snapshot';

export interface KsmConfig {
  readonly execBin: string;
  readonly headroomPercent: number;
}

// Firecracker backs a 2 MiB guest with hugetlb pages, which only a UFFD
// handler restores.
interface HugePagesConfig {
  readonly handlerBin: string;

  // the most data a slept imp's memory file may hold for impd to warm it
  readonly warmCapMib: number;
}

// the RAM the budget keeps for the imps whose names match a pattern
export interface PriorityRam {
  readonly mib: number;
  readonly patterns: readonly string[];

  // the part of mib kept in the budget less the huge page pool; unset keeps all of mib there too
  readonly ordinaryMib?: number;
}

export interface VmConfig extends HostNetConfig {
  // the architecture of the guests this host boots, from the host's own
  readonly guestArch: GuestArch;
  readonly dataDir: string;
  readonly ramBudgetMib: number;
  readonly priorityRam: PriorityRam | null;

  // how long an elastic guest could give back a step before impd unplugs it
  readonly memoryShrinkAfterMs: number;

  // the swap-in rate, in MiB a second, above which an elastic guest grows a step; 0 turns it off
  readonly memorySwapInMibPerS: number;
  readonly watchdogTimeoutS: number;
  readonly watchdogAction: WatchdogAction;
  readonly firecrackerBin: string;
  readonly jailerBin: string | null;
  readonly jailDir: string;
  readonly ksm: KsmConfig | null;
  readonly hugePages: HugePagesConfig | null;

  // an elastic imp's cold boot asks the host for transparent huge pages
  readonly isElasticTransparentHugePages: boolean;

  // an elastic imp's cold boot takes the 2 MiB pool
  readonly isElasticPoolPages: boolean;
  readonly kernelPath: string;

  // impd copies the kernel and system drive in on start, so a rebuild never changes a
  // file that a running VM has open
  readonly kernelSource: string | null;
  readonly systemDriveSource: string;
  readonly storageBackend: StorageBackendKind;
  readonly zfsRoot: string | null;
  readonly isUiomoveBugAllowed: boolean;
}
