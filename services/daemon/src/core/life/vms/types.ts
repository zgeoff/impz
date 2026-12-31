import type { SlotLease } from '../../../platform/db/slot-lease';
import type { CaptureCalls } from '../../../vm/runtime/types';
import type {
  VMRecords,
  VmBoots,
  VmPlacement,
  VmRuntime,
  VmSleeps,
  VmWakes,
} from '../../../vm/runtime/vm-runtime';

export interface BootParent {
  readonly operationId: string;
  readonly step: string;
}

// What the steps of a start, a sleep and a capture ask of the imp service, by imp ID, so work that a
// restart cut finishes without the closures of the process that queued it.
export interface WakeDependencies extends CaptureCalls {
  readonly probeBootTemplate: (impID: string, vmID: string) => Promise<boolean>;
  readonly probeVmHeld: (impID: string) => Promise<boolean>;

  // whether the governor holds a grant for the VM, which it alone knows
  readonly hasGrant: (vmID: string) => boolean;

  // ends the grant of a start that was undone, once its VM is known to be gone
  readonly releaseGrant: (impID: string, vmID: string) => Promise<void>;

  // throws for a VM with no grant
  readonly recordVmLaunch: (impID: string, vmID: string) => void;
  readonly sampleKernelFault: () => void;
  readonly readKernelFault: (recovered?: boolean) => {
    readonly owners: ReadonlySet<string> | null;
    readonly seenAt: number;
    readonly vmOrder?: ReadonlyMap<string, 'before' | 'after'>;
    readonly bootID: string | null;
  } | null;
}

export type LaunchCalls = Pick<
  WakeDependencies,
  | 'hasGrant'
  | 'limitGuestMemory'
  | 'probeBootTemplate'
  | 'probeVmHeld'
  | 'recordVmLaunch'
  | 'releaseGrant'
  | 'writeVmEnd'
>;

export interface VMsDependencies<Part extends 'boots' | 'wakes' = never> {
  // the VM runtime, which is built after the operations that run on it
  readonly findRuntime: () => Pick<VmRuntime, Part | 'probeVmGone' | 'records'>;
  readonly findCalls: () => LaunchCalls;
  readonly now: () => number;
}

type LaunchPlan<Launch extends VmBoots['launch'] | VmWakes['launch']> = Parameters<Launch>[0];

type CallerBoot = VmPlacement & { readonly vmId: string; readonly replacedVM?: string };

// The VM of a cold boot, with the memory that its launch is granted and the end that it leaves
export interface BootVMs extends Omit<VmBoots, 'launch' | 'runForCaller'> {
  // asks for the memory with `admit` when nothing holds a grant for the VM
  readonly launch: (
    plan: LaunchPlan<VmBoots['launch']>,
    admit: () => Promise<void>,
  ) => ReturnType<VmBoots['launch']>;

  // Stops a VM and drops its record; a VM with no record is a no-op. A stop that fails throws and
  // keeps the record.
  readonly removeVM: (vmID: string) => Promise<void>;

  // runs the boot of a caller that waits for it, and commits its end itself
  readonly runForCaller: <T>(boot: CallerBoot, run: () => Promise<T>) => Promise<T>;
}

type PlacedVM = Parameters<VmWakes['applyLimit']>[0];

// The VM of a wake or of a boot template's restore, with the same
export interface WakeVMs extends Omit<
  VmWakes,
  'applyLimit' | 'launch' | 'liftLimit' | 'runForCaller'
> {
  // Asks for the RAM first when nothing holds a grant for the VM. The CPU and memory limits lift for
  // the load, except for a boot template's.
  readonly launch: (
    plan: LaunchPlan<VmWakes['launch']>,
    lease: SlotLease,
    admit: () => Promise<void>,
  ) => ReturnType<VmWakes['launch']>;

  // the VM that a record names, whose processes may be gone; null when none does
  readonly findVM: (vmID: string) => { readonly pid: number | null } | null;

  // Stops a VM whose launch was cut before it ended, and returns whether there was one.
  readonly removeUnfinishedLaunch: (vmID: string) => Promise<boolean>;

  // Stops what is left of a VM that is about to launch again under the same ID, such as the page
  // handler of a VM that died.
  readonly removeRemains: (vmID: string) => Promise<void>;

  // lifts the limits of a launched VM that this impd did not launch
  readonly liftLimit: (vm: PlacedVM) => Promise<void>;

  // gives the limits back that the launch lifted
  readonly applyLimit: (vm: PlacedVM) => Promise<void>;
  readonly removeVM: (vmID: string) => Promise<void>;

  // runs the wake of a caller that waits for it, and commits its end itself
  readonly runForCaller: <T>(
    vmID: string,
    replacedVM: string | undefined,
    run: () => Promise<T>,
  ) => Promise<T>;
}

interface SleepingVM extends PlacedVM {
  // what the guest holds plugged, which the memory limit of its cgroup allows; null leaves the limit
  // to the size that the imp's snapshot recorded
  readonly pluggedMib: number | null;
}

export interface SleepVMs extends Omit<VmSleeps, 'applyLimit' | 'liftLimits'> {
  readonly liftLimits: (vm: SleepingVM) => Promise<void>;

  // gives back the limits that were lifted for the snapshot
  readonly applyLimit: (vm: SleepingVM) => Promise<void>;
  readonly stop: VMRecords['stop'];

  // whether impd itself stopped the VM, as its record says
  readonly probeStopped: (vmID: string) => boolean;
  readonly removeRecord: VMRecords['remove'];
}
