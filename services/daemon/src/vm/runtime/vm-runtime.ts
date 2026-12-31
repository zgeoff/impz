import type { VmDriver } from '../../core/drivers/vm/types';
import type { CpuSettings } from '../../platform/db/list-imps';
import type { TemplateBuildPlan } from '../backends/firecracker/create-template-vm';
import type { GroupProcess } from '../backends/firecracker/group-record';
import type { BootConfig, GuestReady, StepTimings } from '../backends/firecracker/types';
import type { GuestMemory, StartedVm, VmRunner } from '../backends/firecracker/vm-runner';
import type { AgentDial } from '../imps-contract/agent-dial';
import type { MemoryIdentity, UnusableMemory } from '../imps-contract/types';
import type { VmHandle, Vmm } from '../imps-contract/vm-handle';
import type { SnapshotMetaJson } from '../sleep/snapshot-meta';
import type { SnapshotPaths } from '../storage/build-imp-paths';
import type { MemoryCapture } from './create-memory-capture';
import type { OptionalSleepHow } from './sleep-params';
import type { BootParent, ForcedSleepRequest, WakeOutcome, WakeRequest } from './types';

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

// What a sleep that puts the imp to sleep commits in the transaction that marks it asleep
interface SleepCommit {
  // what asked for the sleep, for the event
  readonly trigger: string;

  // how long the imps layer prepared the sleep, for the event
  readonly prepareMs: number;

  // the snapshot meta as JSON, which the sleep stamps with its createdAt and keeps as the meta of
  // the sleep artifact
  readonly meta: Omit<SnapshotMetaJson, 'createdAt'>;
}

interface SleepPlan extends VmPlacement {
  readonly parent?: BootParent;
  readonly forced?: ForcedSleepRequest | undefined;
  readonly stopHow?: OptionalSleepHow;

  // where a sleep that commits no artifact writes its snapshot
  readonly target?: SnapshotPaths;

  // the sleep artifact that the guest woke from, which the snapshot's diff builds on
  readonly base?: { readonly artifactId: string; readonly storageKey: string };

  // what the guest holds plugged, which the memory limit of its cgroup allows
  readonly pluggedMib?: number;

  // without it the sleep only writes the snapshot, and the caller settles the imp's row
  readonly commit?: SleepCommit;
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

  // restores the memory, or decides what its failure becomes: a fresh boot when the request allows
  // one, otherwise a failure that says the memory is unusable. A wake fails without a fallback when
  // a process of the failed wake survives.
  readonly wakeVm: (request: WakeRequest) => Promise<WakeOutcome>;
  readonly readWakeRefusal: (request: WakeRequest) => UnusableMemory | null;

  // the host half of a memory's identity
  readonly readHostIdentity: () => MemoryIdentity;

  // why the host cannot load a memory, or null when it can
  readonly findIncompatibility: (
    memory: MemoryIdentity,
    host: MemoryIdentity,
  ) => UnusableMemory | null;
  readonly sleepVm: (
    handle: VmHandle,
    plan: SleepPlan,
  ) => Promise<Readonly<Record<string, number>>>;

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
