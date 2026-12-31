import type { GuestArch } from '@impz/api';
import type { SlotAddress } from '../../../host-net/net/derive-slot-address';
import type { GuestLink } from '../../../platform/db/slot-lease';
import type { Claim } from '../../agent-client/send-agent-request';
import type { ImpVmPaths } from '../../storage/vm-paths';
import type { ImpCgroup } from './cpu-cgroups';
import type { JailUser, ScratchFile } from './create-jails';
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
  readonly purpose: 'boot' | 'wake' | 'restore';

  // the guest's network namespace; none when its tap is on the host
  readonly netns?: string | null;

  // An empty drive file that the jail holds at the path a restored memory names for its drive,
  // which is another imp's. The load opens it, and the resume step patches the drive to the real
  // disk before the guest runs.
  readonly scratchDisk?: ScratchFile;

  // A boot template's restore: the jail holds a placeholder drive, and the imp's disk comes late.
  // The template's files reach the jail only as read-only files, so no jail takes the ownership of
  // what every imp shares, and the page handler reads the memory file from here.
  readonly template?: { readonly placeholderPath: string; readonly memFile: string };
}

// What a boot configures in a launched VM.
export interface BootConfig {
  readonly arch: GuestArch;
  readonly kernelPath: string;
  readonly systemDrivePath: string;
  readonly address: SlotAddress;

  // the tap that the guest's NIC attaches to, in the namespace when the lease has one; the
  // address's own when left out
  readonly tap?: string;
  readonly impId: string;
  readonly hostname: string;
  readonly vcpus: number;
  readonly memoryMib: number;
  readonly maxMemoryMib: number;

  // the host's own pages when left out
  readonly hugePages?: HugePages;
  readonly dns: readonly string[];
  readonly isIdentityReset: boolean;

  // the inside link: the kernel's boot args and the NIC's MAC carry it
  readonly link: GuestLink;
}

export interface LoadPlan {
  // the files of the memory that the VM loads, where the sleep artifact keeps them
  readonly vmstate: string;
  readonly memFile: string;

  // 2M restores through a page handler, None restores a 2 MiB snapshot on the host's pages, and a
  // plan without it restores on the page size the snapshot recorded
  readonly hugePages?: HugePages;

  // the tap that the NIC of the saved guest moves to, which a snapshot of a host tap needs in a
  // namespace
  readonly tap?: string;

  // the VM's own vsock socket, for a memory that names another VM's
  readonly vsockPath?: string;

  // whether Firecracker tracks the pages the guest writes, which a diff snapshot builds on; on when
  // left out. A boot template's restore tracks none.
  readonly hasDirtyTracking?: boolean;
}

export interface ResumeOptions {
  // the disk that the root drive is patched to before the guest runs
  readonly diskPath?: string;
}

export type GuestExpectation =
  | { readonly kind: 'boot' }
  | { readonly kind: 'wake'; readonly hasPageHandler: boolean }

  // the guest of a template, once its claim answered
  | { readonly kind: 'claimed' };

export interface GuestReady {
  readonly firecrackerVersion: string;
  readonly agentVersion: string;
  readonly timings: StepTimings;
  readonly bootId?: string | undefined;
  readonly guestSteps?: Readonly<Record<string, number>> | undefined;
  readonly identityReset?: string | undefined;
  readonly pageHandler?: UffdStats | undefined;
}

// A boot template's restored guest, which answers only `ping` and `claim` and is sent no `resumed`.
export interface ParkedGuest {
  readonly timings: StepTimings;
}

// what a guest's agent says about its boot ID after a new identity: in its answer, and in a ping
export interface ReidentifiedGuest {
  readonly answeredBootId: string;
  readonly pingedBootId: string | undefined;
}

export interface SnapshotPlan {
  readonly type: SnapshotType;

  // whether the diff builds on the memory that the VM woke from, which its file holds first
  readonly isOnBase: boolean;
}

// What a boot template's parked guest is given as the imp it becomes: the identity, and the disk
// that its root drive moves to before the guest touches it
export interface ParkedClaim {
  readonly claim: Omit<Claim, 'diskBytes' | 'unixMs'>;
  readonly diskPath: string;
  readonly diskBytes: number;
}

export interface SpawnedProcess {
  readonly pid: number;
  readonly exitCode: number | null;
  readonly unref: () => void;
}

interface SpawnOptions {
  readonly stdin: 'ignore' | 'pipe';
  readonly stdout: number;
  readonly stderr: number;
}

export type SpawnVm = (
  argv: string[],
  options: SpawnOptions,
) => SpawnedProcess & { readonly stdin?: Bun.FileSink | number | null | undefined };
