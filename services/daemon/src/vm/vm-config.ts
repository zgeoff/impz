import type { GuestArch } from '@impz/api';
import type { HostNetConfig } from '../core/drivers/network/types';

export type StorageBackendKind = 'xfs' | 'zfs';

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

export interface VmConfig extends HostNetConfig {
  // the architecture of the guests this host boots, from the host's own
  readonly guestArch: GuestArch;
  readonly dataDir: string;
  readonly firecrackerBin: string;
  readonly jailerBin: string | null;
  readonly jailDir: string;
  readonly ksm: KsmConfig | null;
  readonly hugePages: HugePagesConfig | null;
  readonly kernelPath: string;

  // impd copies the kernel and system drive in on start, so a rebuild never changes a
  // file that a running VM has open
  readonly kernelSource: string | null;
  readonly systemDriveSource: string;
  readonly storageBackend: StorageBackendKind;
  readonly zfsRoot: string | null;
  readonly isUiomoveBugAllowed: boolean;
}
