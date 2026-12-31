import type { VmDriver } from '../../core/drivers/vm/types';
import type { CpuSettings } from '../../platform/db/list-imps';
import type { SlotLease } from '../../platform/db/slot-lease';
import type { Reidentity } from '../agent-client/send-agent-request';
import type { TemplateBuildPlan } from '../backends/firecracker/create-template-vm';
import type { HugePages } from '../backends/firecracker/firecracker-client';
import type { GroupProcess } from '../backends/firecracker/group-record';
import type {
  BootConfig,
  GuestReady,
  MemoryBase,
  ParkedClaim,
  ParkedGuest,
  ReidentifiedGuest,
  StepTimings,
} from '../backends/firecracker/types';
import type { GuestMemory, StartedVm, VmRunner } from '../backends/firecracker/vm-runner';
import type { AgentDial } from '../imps-contract/agent-dial';
import type { MemoryIdentity, UnusableMemory } from '../imps-contract/types';
import type { VmHandle, Vmm } from '../imps-contract/vm-handle';
import type { SnapshotPaths } from '../storage/build-imp-paths';
import type { MemoryCapture } from './create-memory-capture';

// Facts about a hypervisor that no method sits behind. A feature with methods, such as hotplug, is
// a null field of the runtime.
interface VmmTraits {
  readonly vmm: Vmm;
  readonly hasDiffMemory: boolean;
  readonly hasHugePages: boolean;
  readonly hasJail: boolean;
  readonly isRestoreStrict: boolean;

  // whether the host captures memory that another imp wakes with: the setting is on, and guests run
  // in a jail and a namespace
  readonly hasMemoryCapture: boolean;
}

export type VmPhase = 'gone' | 'launched' | 'loaded' | 'running' | 'paused' | 'unresponsive';

export type RunningVm = Omit<StartedVm, 'pid'> & {
  // set when the guest is a boot template's restore, which took the imp's identity
  readonly restoredFrom?: 'template';
};

export interface AdoptedVm {
  readonly previousVMID?: string;
  readonly handle: VmHandle;
  readonly impId: string;

  // what the VM was when the adoption found it; the adoption resumes nothing
  readonly phase: VmPhase;

  // resumes a paused VM and returns its phase after; the reconciler calls it only for an imp
  // whose row lets a guest run
  readonly resume: () => Promise<VmPhase>;

  // the imp's socket had other processes of its own, which the adoption tried to stop
  readonly hasStrays: boolean;

  // a stray of the imp's socket that the adoption could not stop is still running
  readonly hasLiveStrays: boolean;

  // the VM is the one that a row an older impd wrote, with a pid and no VM ID, names
  readonly isNamedByLegacyRow: boolean;

  // places the VM in its imp's cgroup, for an imp whose row lets a guest run
  readonly adoptCgroup: (placement: Pick<VmPlacement, 'cpu' | 'memoryMib'>) => void;

  // finishes a wake that impd did not: admit runs first and must admit the VM's RAM, then a paused
  // VM resumes, and the call waits for the guest agent
  readonly wake: (admit: () => Promise<void>) => Promise<FinishedWake>;
}

interface FinishedWake {
  readonly agentVersion: string;
  readonly firecrackerVersion: string;
  readonly bootId?: string | undefined;
}

// What the guest is and where its imp sits. The runtime finds the paths, the jail, the cgroup and
// the binaries from the imp ID and these fields.
export interface VmPlacement {
  readonly impId: string;
  readonly slot: number;
  readonly cpu: CpuSettings;
  readonly memoryMib: number;

  // the jail user's uid and gid; null when the imp has no jail
  readonly jailUid: number | null;
}

interface BootLaunch extends VmPlacement {
  readonly vmId: string;
  readonly readOnlyFiles: readonly string[];
  readonly netns: string | null;
}

interface CallerBoot extends VmPlacement {
  readonly vmId: string;
  readonly replacedVM?: string;
}

// What a cold boot runs on its VM. The core holds their order, what a restart does to each one, and
// when to undo.
export interface VmBoots {
  // asks for the memory with `admit` when nothing holds a grant for the VM
  readonly launch: (plan: BootLaunch, admit: () => Promise<void>) => Promise<StepTimings>;
  readonly inspect: (vmID: string) => Promise<VmPhase>;
  readonly configure: (vmID: string, config: BootConfig) => Promise<void>;
  readonly resume: (vmID: string) => Promise<void>;
  readonly waitForGuest: (vmID: string) => Promise<GuestReady>;

  // Stops a VM and drops its record; a VM with no record is a no-op. The disk stays open until the
  // process is gone, so a stop that fails throws and keeps the record.
  readonly removeVM: (vmID: string) => Promise<void>;

  // what the log of the imp's VM says of a failed step
  readonly buildFailure: (impID: string, error: unknown) => Error;

  // Runs the boot of a caller that waits for it, and commits its end itself. A jailed VM that can
  // have no cgroup is refused before the run, and the launch in it takes the cgroup that this made.
  readonly runForCaller: <T>(boot: CallerBoot, run: () => Promise<T>) => Promise<T>;
}

// The VM that a wake or a boot template's restore loads its memory into
export interface WakePlan extends VmPlacement {
  readonly vmId: string;
  readonly readOnlyFiles: readonly string[];
  readonly memory: { readonly vmstate: string; readonly memFile: string };

  // null restores on the page size that the memory recorded
  readonly hugePages: HugePages | null;

  // set for the memory of a memory fork, which names the source's disk and socket
  readonly fork: { readonly sourceDiskPath: string } | null;

  // set for a boot template's memory, which names the placeholder in place of a disk
  readonly template: { readonly placeholderPath: string } | null;

  // the load names the imp's own socket, whatever the memory holds
  readonly isVsockOverridden: boolean;
}

type PlacedVm = VmPlacement & Pick<WakePlan, 'vmId'>;

type WokenVm = Pick<WakePlan, 'impId' | 'vmId'>;

// What a wake runs on its VM. The core holds their order, what a restart does to each one, and when
// to undo. A call that fails on a VM throws what the VM's log says of it.
export interface VmWakes {
  // Asks for the RAM first when nothing holds a grant for the VM. The CPU and memory limits lift for
  // the load, except for a boot template's.
  readonly launch: (
    plan: WakePlan,
    lease: SlotLease,
    admit: () => Promise<void>,
  ) => Promise<StepTimings>;
  readonly inspect: (vmID: string) => Promise<VmPhase>;

  // the VM that a record names, whose processes may be gone; null when none does
  readonly findVM: (vmID: string) => { readonly pid: number | null } | null;

  // Stops a VM whose launch was cut before it ended, and returns whether there was one.
  readonly removeUnfinishedLaunch: (vmID: string) => Promise<boolean>;

  // Stops what is left of a VM that is about to launch again under the same ID, such as the page
  // handler of a VM that died.
  readonly removeRemains: (vmID: string) => Promise<void>;

  // lifts the limits of a launched VM that this impd did not launch
  readonly liftLimit: (vm: PlacedVm) => Promise<void>;

  // throws for the memory of a fork when the launched VM has no jail or no namespace
  readonly checkSandbox: (plan: WokenVm & Pick<WakePlan, 'fork'>, lease: SlotLease) => void;
  readonly loadMemory: (plan: WakePlan, lease: SlotLease) => Promise<void>;
  readonly resume: (vm: WokenVm & Pick<WakePlan, 'fork'>) => Promise<void>;

  // gives the limits back that the launch lifted
  readonly applyLimit: (vm: PlacedVm) => Promise<void>;
  readonly waitForGuest: (vm: WokenVm & Pick<WakePlan, 'hugePages'>) => Promise<GuestReady>;

  // sends a boot template's guest its new identity and its disk, once it waits for them
  readonly waitForParkedGuest: (vm: WokenVm) => Promise<ParkedGuest>;
  readonly claimParkedGuest: (
    vm: WokenVm,
    request: Readonly<Omit<ParkedClaim, 'diskPath'>>,
  ) => Promise<StepTimings>;
  readonly waitForClaimedGuest: (vm: WokenVm) => Promise<GuestReady>;

  // Sends a woken guest a new identity, and is safe to send again. Throws WrongGuestError for an
  // agent that cannot take one.
  readonly claimGuest: (vm: WokenVm, identity: Reidentity) => Promise<ReidentifiedGuest>;

  // Stops a VM and drops its record; a VM with no record is a no-op. The disk stays open until the
  // process is gone, so a stop that fails throws VmSurvivedError and keeps the record.
  readonly removeVM: (vmID: string) => Promise<void>;

  // runs the wake of a caller that waits for it, and commits its end itself
  readonly runForCaller: <T>(
    vmID: string,
    replacedVM: string | undefined,
    run: () => Promise<T>,
  ) => Promise<T>;
}

export interface SleepingVm extends PlacedVm {
  // what the guest holds plugged, which the memory limit of its cgroup allows; null leaves the limit
  // to the size that the imp's snapshot recorded
  readonly pluggedMib: number | null;
}

// The memory that a guest woke from, which its next snapshot can be a diff on
interface SnapshotBase {
  readonly artifactId: string;

  // copies the memory to where the snapshot goes
  readonly clone: () => Promise<void>;
}

// What a sleep runs on its VM. The core holds their order, what a restart does to each one, and when
// to undo.
export interface VmSleeps {
  // Runs the sleep of a caller that waits for it, and gives it the VM's process. Throws before the
  // run for a VM that no record names or that has no process.
  readonly runForCaller: <T>(vm: PlacedVm, run: (pid: number) => Promise<T>) => Promise<T>;

  // refuses a VM whose page handler is gone, and changes nothing
  readonly checkMemory: (vmID: string) => Promise<void>;
  readonly inspect: (vmID: string) => Promise<VmPhase>;
  readonly liftLimits: (vm: SleepingVm) => Promise<void>;

  // gives back the limits that were lifted for the snapshot
  readonly applyLimit: (vm: SleepingVm) => Promise<void>;

  // Makes the files of the snapshot while the guest runs, and keeps beside them the type that it
  // returns. Without a base that the VM can still build on, the snapshot is a full one.
  readonly copyMemoryBase: (
    vm: PlacedVm,
    target: SnapshotPaths,
    base: SnapshotBase | null,
  ) => Promise<MemoryBase>;
  readonly pause: (vmID: string) => Promise<void>;
  readonly resume: (vmID: string) => Promise<void>;

  // whether a process other than the VM holds the VM's API socket
  readonly probeSharedSocket: (vmID: string) => boolean;

  // snapshots the paused VM into the files that were made for it, as the type kept beside them
  readonly writeMemory: (vmID: string, target: SnapshotPaths) => Promise<void>;

  // Marks the memory that the VM woke from as no base for a diff. A snapshot that failed late may
  // have cleared the log of dirty pages.
  readonly loseBase: (impID: string, artifactId: string) => void;

  // Stops the VM and keeps its record, which says that impd stopped it. Safe to repeat. Throws when
  // a process survives, and when the record can't be written.
  readonly stop: (vmID: string) => Promise<void>;

  // whether impd itself stopped the VM, as its record says
  readonly probeStopped: (vmID: string) => boolean;

  // Flushes the files of the snapshot once the VM has stopped. With an imp's ID, it also works for a
  // VM whose record is gone.
  readonly commitMemory: (
    vmID: string,
    target: SnapshotPaths,
    stoppedImpID: string | undefined,
  ) => Promise<StepTimings>;

  // removes the files of a snapshot that landed nowhere
  readonly removeFiles: (target: SnapshotPaths) => void;

  // Removes the jail and the record of a VM that stopped. A jail that will not go is logged, and
  // the record stays for the next startup to find.
  readonly removeGroup: (vmID: string) => Promise<void>;
  readonly removeRecord: (vmID: string) => void;
}

interface VmTemplates {
  readonly create: (plan: TemplateBuildPlan) => Promise<void>;
  readonly probeBuildGone: (
    vmID: string,
    apiSocket: string,
    processes: readonly GroupProcess[],
  ) => boolean;
}

export interface MemoryHotplug {
  readonly readGuestMemory: (handle: VmHandle) => Promise<GuestMemory>;
  readonly requestPluggedMib: (handle: VmHandle, mib: number) => Promise<void>;
}

interface StopOptions {
  readonly isGraceful: boolean;

  // the imp of a VM whose group record may be gone, so no process that is surely another imp's
  // counts as that VM
  readonly impID?: string;
}

// The only VM surface outside vm/.
export interface VmRuntime {
  readonly traits: VmmTraits;

  readonly boots: VmBoots;

  // makes the imp's cgroup ahead of a wake, so a wake that cannot have one is refused before it
  // costs another imp its RAM; throws NoJailCgroupError when a jailed VM can have none
  readonly setupCgroup: (placement: VmPlacement) => void;

  readonly wakes: VmWakes;

  // the host half of a memory's identity
  readonly readHostIdentity: () => MemoryIdentity;

  // why the host cannot load a memory, or null when it can
  readonly findIncompatibility: (
    memory: MemoryIdentity,
    host: MemoryIdentity,
  ) => UnusableMemory | null;
  readonly sleeps: VmSleeps;

  // removes the jail of an imp that has no VM to stop, such as one that an earlier removal left
  readonly removeJail: (impId: string) => Promise<void>;

  // stops the whole group and removes its jail; throws VmSurvivedError when a process survives
  readonly stopVm: (handle: VmHandle, options: StopOptions) => Promise<void>;

  // one entry per group found after a restart
  readonly listMemoryVMs: VmDriver['listMemoryVMs'];
  readonly adoptVms: () => Promise<readonly AdoptedVm[]>;
  readonly readVmPhase: (handle: VmHandle) => Promise<VmPhase>;
  readonly probeVm: (handle: VmHandle) => Promise<boolean>;
  readonly probeVmGone: (impID: string, vmID: string) => boolean;
  readonly probeAgent: (handle: VmHandle, deadlineMs?: number) => Promise<boolean>;
  readonly dialAgent: (handle: VmHandle) => AgentDial;
  readonly readGuestUptimeMs: (handle: VmHandle) => Promise<number | null>;
  readonly probeDiskFree: (impId: string) => boolean;
  readonly growDisk: (handle: VmHandle, bytes: number) => Promise<void>;
  readonly hotplug: MemoryHotplug | null;

  // Takes a running guest's memory with its disk. It settles a cut capture on every host, and
  // `traits` says whether this one starts new ones.
  readonly memoryCapture: MemoryCapture;

  // lets the VMs of the jail group `gid` read memory that another imp's VM wrote
  readonly setupMemoryFiles: VmRunner['setupMemoryFiles'];
  readonly templates: VmTemplates | null;
}
