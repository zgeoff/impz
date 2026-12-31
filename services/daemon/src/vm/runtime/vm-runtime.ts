import type { VmDriver } from '../../core/drivers/vm/types';
import type { CpuSettings } from '../../platform/db/list-imps';
import type { SlotLease } from '../../platform/db/slot-lease';
import type { Reidentity } from '../agent-client/send-agent-request';
import type { HugePages } from '../backends/firecracker/firecracker-client';
import type { GroupProcess } from '../backends/firecracker/group-record';
import type {
  BootConfig,
  GuestReady,
  ParkedClaim,
  ParkedGuest,
  ReidentifiedGuest,
  SnapshotPlan,
  StepTimings,
} from '../backends/firecracker/types';
import type { GuestMemory, StartedVm, VmRunner } from '../backends/firecracker/vm-runner';
import type { AgentDial } from '../imps-contract/agent-dial';
import type { MemoryIdentity, UnusableMemory } from '../imps-contract/types';
import type { VmHandle, Vmm } from '../imps-contract/vm-handle';
import type { SnapshotPaths } from '../storage/build-imp-paths';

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

  // finishes a wake that impd did not: a paused VM resumes, and the call waits for the guest agent.
  // The caller admits the VM's RAM first.
  readonly wake: () => Promise<FinishedWake>;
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

// What the host keeps of a VM that it launched, until its record is removed
interface VMRecord {
  readonly impID: string;
  readonly pid: number | null;

  // null for a VM that an older impd launched
  readonly launchedAtMs: number | null;

  // whether the launch ended, with every helper process of the VM started
  readonly hasLaunched: boolean;

  // whether impd itself stopped the VM
  readonly isStopped: boolean;
}

export interface VMRecords {
  // null when no record names the VM
  readonly read: (vmID: string) => VMRecord | null;

  // Stops the VM and keeps its record, which says that impd stopped it. Safe to repeat. The disk
  // stays open until the process is gone, so any failure throws VmSurvivedError.
  readonly stop: (vmID: string) => Promise<void>;
  readonly remove: (vmID: string) => void;
}

// What a cold boot runs on its VM. The core holds their order, what a restart does to each one, and
// when to undo.
export interface VmBoots {
  readonly launch: (plan: BootLaunch) => Promise<StepTimings>;
  readonly inspect: (vmID: string) => Promise<VmPhase>;
  readonly configure: (vmID: string, config: BootConfig) => Promise<void>;
  readonly resume: (vmID: string) => Promise<void>;
  readonly waitForGuest: (vmID: string) => Promise<GuestReady>;

  // what the log of the imp's VM says of a failed step
  readonly buildFailure: (impID: string, error: unknown) => Error;

  // Makes the cgroup that the imp's next launch takes. Throws NoJailCgroupError for a jailed VM that
  // can have none.
  readonly setupCgroup: (placement: VmPlacement) => void;

  // forgets a cgroup that no launch took
  readonly forgetCgroup: (impID: string) => void;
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
}

type PlacedVm = VmPlacement & Pick<WakePlan, 'vmId'>;

type WokenVm = Pick<WakePlan, 'impId' | 'vmId'>;

// What a wake runs on its VM. The core holds their order, what a restart does to each one, and when
// to undo. A call that fails on a VM throws what the VM's log says of it.
export interface VmWakes {
  // the CPU limit lifts for the load, except for a boot template's
  readonly launch: (plan: WakePlan, lease: SlotLease) => Promise<StepTimings>;
  readonly inspect: (vmID: string) => Promise<VmPhase>;

  // lifts the CPU limit of a launched VM that this impd did not launch
  readonly liftLimit: (vm: PlacedVm) => void;

  // throws for the memory of a fork when the launched VM has no jail or no namespace
  readonly checkSandbox: (plan: WokenVm & Pick<WakePlan, 'fork'>, lease: SlotLease) => void;
  readonly loadMemory: (plan: WakePlan, lease: SlotLease) => Promise<void>;
  readonly resume: (vm: WokenVm & Pick<WakePlan, 'fork'>) => Promise<void>;

  // gives back the limit that the launch lifted
  readonly applyLimit: (vm: PlacedVm) => void;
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

  // Forgets the cgroup that the launch made. A later call for the VM sets it up again.
  readonly forgetCgroup: (vmID: string) => void;
}

// What a sleep and a capture run on a VM. The core holds their order, what a restart does to each
// one, and when to undo.
export interface VmSleeps {
  // the VM's process; throws for a VM that no record names or that has none
  readonly requireProcess: (vmID: string) => number;

  // Sets up the cgroup of the running VM once for the calls to come. Without it, each call that
  // needs the cgroup sets it up.
  readonly setupCgroup: (vm: PlacedVm) => void;
  readonly forgetCgroup: (vmID: string) => void;

  // refuses a VM whose page handler is gone, and changes nothing
  readonly checkMemory: (vmID: string) => Promise<void>;
  readonly inspect: (vmID: string) => Promise<VmPhase>;
  readonly liftLimits: (vm: PlacedVm) => void;

  // gives back the limits that were lifted for the snapshot
  readonly applyLimit: (vm: PlacedVm) => void;

  // Makes the empty files of the snapshot while the guest runs, and returns what it can be. `base`
  // is the memory that the guest woke from. A plan that builds on it waits for the caller to copy
  // that memory into the memory file, and the snapshot stays a full one until `useMemoryBase`.
  readonly createMemoryFiles: (
    vm: PlacedVm,
    target: SnapshotPaths,
    base: Readonly<{ artifactId: string }> | null,
  ) => Promise<SnapshotPlan>;

  // makes the snapshot a diff on the memory that its file now holds
  readonly useMemoryBase: (target: SnapshotPaths) => void;
  readonly pause: (vmID: string) => Promise<void>;
  readonly resume: (vmID: string) => Promise<void>;

  // whether a process other than the VM holds the VM's API socket
  readonly probeSharedSocket: (vmID: string) => boolean;

  // snapshots the paused VM into the files that were made for it, as the type kept beside them
  readonly writeMemory: (vmID: string, target: SnapshotPaths) => Promise<void>;

  // whether the VM keeps a log of dirty pages, which a snapshot clears
  readonly readDirtyTracking: (vmID: string) => Promise<boolean>;

  // Marks the memory that the VM woke from as no base for a diff. A snapshot that failed late may
  // have cleared the log of dirty pages.
  readonly loseBase: (impID: string, artifactId: string) => void;

  // flushes the files of the snapshot while its VM runs on
  readonly finishMemory: (vmID: string, target: SnapshotPaths) => Promise<StepTimings>;

  // Ends the host's side of every connection to the guest's agent. A snapshot ends the guest's side,
  // and the host's would stay open for ever.
  readonly closeStreams: (vmID: string) => void;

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

  // removes the jail, the record and the cgroup of a VM that stopped, and throws when one stays
  readonly removeStoppedVM: (vm: Pick<PlacedVm, 'impId' | 'vmId'>) => Promise<void>;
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

// What an adoption knows of an imp beside its VM's group record, which one that an older impd wrote
// may lack
export interface KnownImp {
  // what logs show in place of the ID
  readonly name: string;
  readonly jailUid: number | null;

  // the pid that an older impd kept for the imp's VM
  readonly legacyPid: number | null;
}

// The only VM surface outside vm/.
export interface VmRuntime {
  readonly traits: VmmTraits;
  readonly records: VMRecords;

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

  // Finds the VMs that an earlier impd left, given every imp by its ID. The jail of an imp that has
  // no entry goes.
  readonly adoptVms: (imps: ReadonlyMap<string, KnownImp>) => Promise<readonly AdoptedVm[]>;
  readonly readVmPhase: (handle: VmHandle) => Promise<VmPhase>;
  readonly probeVm: (handle: VmHandle) => Promise<boolean>;
  readonly probeVmGone: (impID: string, vmID: string) => boolean;
  readonly probeAgent: (handle: VmHandle, deadlineMs?: number) => Promise<boolean>;
  readonly dialAgent: (handle: VmHandle) => AgentDial;
  readonly readGuestUptimeMs: (handle: VmHandle) => Promise<number | null>;
  readonly probeDiskFree: (impId: string) => boolean;
  readonly growDisk: (handle: VmHandle, bytes: number) => Promise<void>;
  readonly hotplug: MemoryHotplug | null;

  // lets the VMs of the jail group `gid` read memory that another imp's VM wrote
  readonly setupMemoryFiles: VmRunner['setupMemoryFiles'];
  readonly templates: VmDriver['templates'];

  // whether every process of a template build has exited, the ones that its records name included
  readonly probeBuildGone: (
    vmID: string,
    apiSocket: string,
    processes: readonly GroupProcess[],
  ) => boolean;
}
