import type { Clock } from '@zgeoff/std';
import type { VmDriver, VmOperations } from '../../core/drivers/vm/types';
import type { Reidentity } from '../agent-client/send-agent-request';
import type { ImpCgroup } from '../backends/firecracker/cpu-cgroups';
import type { GroupIndex } from '../backends/firecracker/create-group-index';
import type { JailUser, ScratchFile } from '../backends/firecracker/create-jails';
import type { FoundVm } from '../backends/firecracker/start-firecracker';
import type {
  BootConfig,
  GuestExpectation,
  GuestReady,
  LoadPlan,
  MemoryBase,
  ParkedClaim,
  ParkedGuest,
  ReidentifiedGuest,
  ResumeOptions,
  StepTimings,
} from '../backends/firecracker/types';
import type { VmRunner } from '../backends/firecracker/vm-runner';
import type { VmHandle } from '../imps-contract/vm-handle';
import type { SnapshotPaths } from '../storage/build-imp-paths';
import type { ImpVmPaths } from '../storage/vm-paths';
import type { VmPhase, VmRuntime } from './vm-runtime';

interface VmLaunchPlan {
  readonly vmId: string;
  readonly impId: string;
  readonly firecrackerBin: string;
  readonly cgroup: ImpCgroup | null;
  readonly jail: JailUser | null;
  readonly readOnlyFiles: readonly string[];
  readonly hasPageHandler: boolean;
  readonly purpose: 'boot' | 'wake' | 'restore';
  readonly netns?: string | null;

  // the drive file that the memory a wake restores names, which is another imp's
  readonly scratchDisk?: ScratchFile;

  // a boot template's restore: its placeholder drive, and the template's memory file
  readonly template?: { readonly placeholderPath: string; readonly memFile: string };

  // the memory that a wake restores, which its page handler serves and its jail's owner reaches
  readonly memory?: { readonly vmstate: string; readonly memFile: string };
}

interface StopOptions {
  readonly isGraceful: boolean;
  readonly keepOutcome?: boolean;

  // the start that launched this VM launches it again, so a memory grant it holds stays
  readonly isRelaunching?: true;
}

// Boot, wake and sleep still pass placement details and consume timings at each step.
export interface VmSteps {
  readonly launch: (plan: VmLaunchPlan) => Promise<StepTimings>;

  // a pure read
  readonly inspect: (handle: VmHandle) => Promise<VmPhase>;
  readonly configureBoot: (handle: VmHandle, config: BootConfig) => Promise<void>;
  readonly loadMemory: (handle: VmHandle, plan: LoadPlan) => Promise<void>;

  // Starts a launched VM or resumes a loaded or paused one; does nothing for one that runs. With a
  // disk path, the root drive is patched to it before the guest runs.
  readonly resume: (handle: VmHandle, options?: ResumeOptions) => Promise<void>;
  readonly waitForGuest: (handle: VmHandle, expect: GuestExpectation) => Promise<GuestReady>;

  // waits for a restored boot template's parked agent, and sends it no `resumed`
  readonly waitForParkedGuest: (handle: VmHandle) => Promise<ParkedGuest>;

  // sends the guest its new identity, then pings it: the boot ID of the answer and the one the ping
  // reports after. The caller judges them. Safe to send again: the agent answers a repeated claim
  // ID with its first answer.
  readonly claimGuest: (handle: VmHandle, identity: Reidentity) => Promise<ReidentifiedGuest>;

  // Gives a parked boot template its disk and its identity: the drive moves to the disk, and the
  // claim goes to the agent. Not safe to send again, because the agent claims once.
  readonly claimParkedGuest: (
    handle: VmHandle,
    request: Readonly<ParkedClaim>,
  ) => Promise<StepTimings>;

  // refuses a VM whose page handler is gone, and changes nothing
  readonly checkMemory: (handle: VmHandle) => Promise<void>;

  // whether a snapshot of the VM resets the dirty page log that its next diff needs
  readonly readDirtyTracking: (handle: VmHandle) => Promise<boolean>;

  // makes the files of the snapshot and copies its base into them, while the guest runs
  readonly copyMemoryBase: (
    handle: VmHandle,
    target: SnapshotPaths,
    cloneBase: (() => Promise<void>) | null,
  ) => Promise<MemoryBase>;
  readonly pause: (handle: VmHandle) => Promise<void>;

  // snapshots the paused VM into the files that copyMemoryBase made
  readonly writeMemory: (
    handle: VmHandle,
    target: SnapshotPaths,
    snapshotType: MemoryBase['snapshotType'],
  ) => Promise<void>;

  // Sets the files of the snapshot up and flushes them, and leaves the VM's sockets alone. The
  // files take the group `gid`, which is the jail group of the imp that restores them.
  readonly finishMemory: (
    handle: VmHandle,
    target: SnapshotPaths,
    gid?: number,
  ) => Promise<StepTimings>;

  // puts the snapshot in place of the target, once stop has ended the VM
  readonly commitMemory: (
    handle: VmHandle,
    target: SnapshotPaths,
    stoppedImpId?: string,
  ) => Promise<StepTimings>;

  // stops every process of the group; leaves its jail and its record to the caller. Throws
  // VmSurvivedError when a process survives
  readonly stop: (handle: VmHandle, options: StopOptions) => Promise<void>;
}

export interface VmStepsDeps {
  readonly dataDir: string;
  readonly runner: VmRunner;
  readonly groups: GroupIndex;
  readonly findVmPaths: (impId: string) => ImpVmPaths;

  // a launch makes the VM's run directory first
  readonly prepareLaunchPaths: (impId: string) => ImpVmPaths;
  readonly stateWaitMs?: number;
  readonly clock: Pick<Clock, 'now' | 'sleep'>;
}

// The steps of a boot or a wake, which launches on a grant alone: the launch asks for the memory
// with `admit` when the governor holds none for the VM.
export interface GrantedSteps extends Omit<VmSteps, 'launch'> {
  readonly launch: (plan: VmLaunchPlan, admit: () => Promise<void>) => Promise<StepTimings>;
}

export interface RuntimeDriver
  extends VmOperations, Pick<VmRuntime, 'growDisk' | 'hotplug' | 'dialAgent' | 'stopVm'> {
  readonly steps: VmSteps;
  readonly scan: (strict?: boolean) => {
    // the processes that no group record names; a foreign one runs in the cgroup of an imp other
    // than the one whose socket it names
    readonly strays: readonly (FoundVm & { readonly isForeign: boolean })[];
    readonly vms: Awaited<ReturnType<VmDriver['listVMs']>>;
    readonly processes: ReturnType<VmRunner['listVms']>;
  };
}
