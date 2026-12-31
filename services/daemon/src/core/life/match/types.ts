import type { ImpRecord } from '../../../platform/db/list-imps';
import type { TryResult } from '../../../platform/process/keyed-mutex';
import type { KernelOopsWatch } from '../../../vm/host/create-kernel-oops-watch';
import type { HostResources } from '../../../vm/host/host-resources';
import type { MemoryAdmission } from '../../../vm/imps-contract/memory-admission';
import type { VmHandle } from '../../../vm/imps-contract/vm-handle';
import type { CpuCgroups } from '../../../vm/runtime';
import type { AdoptedVm, VmRuntime } from '../../../vm/runtime/vm-runtime';
import type { SleepMemory } from '../../../vm/sleep/types';
import type { DiskOperations } from '../../drivers/disk/types';
import type { createKernelFaultReader } from '../../state/create-kernel-fault-reader';
import type { HeldRecord } from '../../turns/types';
import type { SlotLeases } from '../leases/create-slot-leases';
import type { StartDependencies } from '../start/types';

// What the match of an imp reads of the VM that the host has for it
export type FoundVM = Pick<AdoptedVm, 'handle' | 'phase' | 'hasStrays' | 'hasLiveStrays'>;

// The VM IDs that operations launched, read after recovery has run every open one as far as it goes
export interface OperationVMs {
  // the VMs of the operations that are still open, an undo included
  readonly held: ReadonlySet<string>;

  // the VMs of the boots, open or ended
  readonly booted: ReadonlySet<string>;

  // The VMs of the wakes, sleeps and memory captures that are still open, so an undo could not stop
  // or resume them. A fork's wake names the VM of its source.
  readonly wakes: ReadonlySet<string>;
  readonly sleeps: ReadonlySet<string>;
  readonly captures: ReadonlySet<string>;
}

export interface MatchWork<Imp> {
  // the imps that the match settles; the rest belong to work that is open or parked
  readonly imps: readonly Imp[];
  readonly occupied: ReadonlySet<string | null>;
  readonly removing: ReadonlySet<string | null>;
  readonly restarting: ReadonlySet<string | null>;
  readonly restoring: ReadonlySet<string | null>;
}

export interface Matching {
  // After a restart, once the open work has run as far as it goes: makes each imp's row agree with
  // its VM, and stops each VM that no row and no open work names.
  readonly matchImps: () => Promise<void>;

  // tries the guests that wait for their RAM once more
  readonly retryPausedVMs: () => Promise<void>;
  readonly isWaitingForRAM: (impID: string) => boolean;
}

export interface PausedVMs {
  readonly isWaiting: (impID: string) => boolean;

  // resumes the VM once admission has its RAM; one that is refused stays paused and waits
  readonly resume: (imp: HeldRecord, vm: AdoptedVm) => Promise<void>;
  readonly retry: () => Promise<void>;
  readonly forget: (impID: string) => void;
}

export interface MatchTurns {
  readonly withMatchTurn: <T>(
    id: string,
    action: (imp: HeldRecord | undefined) => Promise<T>,
  ) => Promise<T>;

  // takes the imp's turn only when nobody has it or waits for it
  readonly tryWithImp: <T>(
    id: string,
    action: (imp: HeldRecord | undefined) => Promise<T>,
  ) => Promise<TryResult<T>>;
}

export interface LivenessDependencies extends Pick<StartDependencies, 'db'> {
  readonly host: { readonly cgroups: Pick<CpuCgroups, 'probeOomKillSinceStart'> | null };
  readonly vms: Pick<VmRuntime, 'probeVm' | 'stopVm'>;
  readonly cgroups: Pick<CpuCgroups, 'remove'>;
  readonly sleepMemory: Pick<
    SleepMemory,
    'prepareDrop' | 'readLoaded' | 'readMeta' | 'releaseTemplates'
  >;
  readonly faults: Pick<
    ReturnType<typeof createKernelFaultReader>,
    'readKernelFault' | 'readVMFault' | 'sampleKernelFault'
  >;

  // the VMs that the match found, by imp ID: a row that an older impd wrote has no VM ID until its
  // match ends, so its liveness reads the handle here
  readonly adoptedHandles: ReadonlyMap<string, VmHandle>;

  // ends the uses that were counted on a VM that is gone
  readonly tracker: { readonly endVm: (impID: string, vmID: string) => void };

  // when the host last counted the guest's resources
  readonly resources: { readonly readLastSeenAt: (impID: string) => Date | null };

  readonly listParked: () => readonly { readonly impIds: readonly string[] }[];
}

export interface MatchDependencies extends Pick<
  StartDependencies,
  'db' | 'findPaths' | 'prepareMemoryDrop' | 'updateState'
> {
  readonly config: {
    readonly guestNetns: object | null;
    readonly jailerBin: string | null;
    readonly wakeReserveMib: number;
  };

  readonly now: () => number;
  readonly host: Pick<HostResources, 'hugePages' | 'memoryLimit' | 'poolCap'>;
  readonly vms: Pick<
    VmRuntime,
    'adoptVms' | 'dialAgent' | 'hotplug' | 'probeAgent' | 'probeVm' | 'readVmPhase' | 'stopVm'
  >;
  readonly admission: Pick<MemoryAdmission, 'admit' | 'observeAdoption' | 'release'>;
  readonly disk: Pick<DiskOperations, 'isMemoryUsed' | 'markMemoryUsed' | 'readDiskBytes'>;
  readonly sleepMemory: Omit<SleepMemory, 'readMeta' | 'releaseTemplates'>;
  readonly cgroups: Pick<CpuCgroups, 'removeOrphans'>;
  readonly guestNetwork: Pick<
    SlotLeases,
    'ensureSlots' | 'listRetiringLeases' | 'releaseSlot' | 'writeMissingLeases'
  >;
  readonly kernelOops: Pick<KernelOopsWatch, 'readCurrentBootId' | 'readFlag'>;
  readonly faults: Pick<
    ReturnType<typeof createKernelFaultReader>,
    'finishStartup' | 'readVMFault' | 'rememberStartup' | 'sampleKernelFault'
  >;

  readonly adoptedHandles: Map<string, VmHandle & { readonly hasLiveStrays?: boolean }>;
  readonly listParked: () => readonly { readonly impIds: readonly string[] }[];

  // keeps the memory of a VM that won't die charged to its imp
  readonly holdSurvivor: (imp: ImpRecord, vmID: string) => void;

  // begins the measurements of a guest that goes on under this impd
  readonly startCounting: (imp: HeldRecord, handle: VmHandle) => Promise<void>;
  readonly checkAdoptedMerge: (imp: HeldRecord, handle: VmHandle) => Promise<void>;
}
