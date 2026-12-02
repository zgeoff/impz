import type { GuestArch } from '@impz/api';
import type { SlotAddress } from '../../../host-net/net/derive-slot-address';
import type { ImpVmPaths } from '../../storage/vm-paths';
import type { ImpCgroup } from './cpu-cgroups';
import type { JailUser } from './create-jails';
import type { HugePages, SnapshotType } from './firecracker-client';
import type { GroupRecord } from './group-record';
import type { UffdStats } from './start-uffd-handler';

// The backend's record of a VM's processes. It never leaves vm/.
export type ProcessGroup = GroupRecord;

export type StepTimings = Readonly<Record<string, number>>;

export interface LaunchPlan {
  readonly vmId: string;
  readonly firecrackerBin: string;
  readonly paths: ImpVmPaths;
  readonly cgroup: ImpCgroup | null;
  readonly jail: JailUser | null;

  // what the jail binds, which a wake's load and a boot's drives open
  readonly readOnlyFiles: readonly string[];

  // a restore of 2 MiB pages through a page handler
  readonly hasPageHandler: boolean;
  readonly purpose: 'boot' | 'wake';
}

// What a boot configures in a launched VM.
export interface BootConfig {
  readonly arch: GuestArch;
  readonly kernelPath: string;
  readonly systemDrivePath: string;
  readonly address: SlotAddress;
  readonly impId: string;
  readonly hostname: string;
  readonly vcpus: number;
  readonly memoryMib: number;
  readonly maxMemoryMib: number;

  // the host's own pages when left out
  readonly hugePages?: HugePages;
  readonly dns: readonly string[];
  readonly isIdentityReset: boolean;
}

export interface LoadPlan {
  // 2M restores through a page handler, None restores a 2 MiB snapshot on the host's pages, and a
  // plan without it restores on the page size the snapshot recorded
  readonly hugePages?: HugePages;
}

export type GuestExpectation =
  | { readonly kind: 'boot' }
  | { readonly kind: 'wake'; readonly hasPageHandler: boolean };

export interface GuestReady {
  readonly firecrackerVersion: string;
  readonly agentVersion: string;
  readonly timings: StepTimings;
  readonly bootId?: string | undefined;
  readonly guestSteps?: Readonly<Record<string, number>> | undefined;
  readonly identityReset?: string | undefined;
  readonly pageHandler?: UffdStats | undefined;
}

export interface MemoryBase {
  readonly snapshotType: SnapshotType;
  readonly timings: StepTimings;
}
