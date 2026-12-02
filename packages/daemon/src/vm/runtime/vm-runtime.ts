import type { GuestArch } from '@impz/api';
import type { CpuSettings } from '../../platform/db/list-imps';
import type { Claim } from '../agent-client/send-agent-request';
import type { TemplateBuildPlan } from '../backends/firecracker/create-template-vm';
import type { HugePages } from '../backends/firecracker/firecracker-client';
import type { GuestMemory, StartedVm } from '../backends/firecracker/vm-runner';
import type { AgentDial } from '../imps-contract/agent-dial';
import type { Fallback, MemoryIdentity, UnusableMemory } from '../imps-contract/types';
import type { VmHandle, Vmm } from '../imps-contract/vm-handle';
import type { SnapshotPaths } from '../storage/build-imp-paths';
import type { WakeOutcome } from './types';

// Facts about a hypervisor that no method sits behind. A feature with methods, such as hotplug, is
// a null field of the runtime.
interface VmmTraits {
  readonly vmm: Vmm;
  readonly hasDiffMemory: boolean;
  readonly hasHugePages: boolean;
  readonly hasJail: boolean;
  readonly isRestoreStrict: boolean;
}

export type VmPhase = 'gone' | 'launched' | 'loaded' | 'running' | 'paused' | 'unresponsive';

export type RunningVm = Omit<StartedVm, 'pid'>;

export interface AdoptedVm {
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

interface BootPlan extends VmPlacement {
  readonly arch: GuestArch;
  readonly kernelPath: string;
  readonly systemDrivePath: string;
  readonly hostname: string;
  readonly vcpus: number;
  readonly maxMemoryMib: number;

  // the host's own pages when left out
  readonly hugePages?: HugePages;
  readonly dns: readonly string[];
  readonly isIdentityReset: boolean;
}

// What admission says to a wake that asks for its RAM.
export type WakeAdmission =
  | { readonly kind: 'admitted' }
  | { readonly kind: 'no-room'; readonly detail: string };

// A wake of one imp's sleep memory. The runtime decides every fallback: the callbacks hold what
// only the caller can do, at the point in the wake that each names.
export interface WakeRequest extends VmPlacement {
  readonly readOnlyFiles: readonly string[];

  // 2M restores through a page handler, None restores a 2 MiB snapshot on the host's pages, and a
  // request without it restores on the page size the snapshot recorded
  readonly hugePages?: HugePages;

  // the memory to restore; undefined has nothing to restore, so the wake is a fallback with code
  // 'none'
  readonly memory: MemoryIdentity | undefined;
  readonly onUnusableMemory: 'boot' | 'fail';

  // the version the agent of the restored guest must answer with; another one is another guest
  readonly expectedAgentVersion: string | undefined;

  // runs once the memory is compatible, before anything launches: it makes the imp's cgroup and
  // asks for the RAM. A refusal that the caller reports as no-room is a fallback; one it throws
  // reaches the wake's caller.
  readonly admit: () => Promise<WakeAdmission>;

  // boots the guest fresh once the wake has given up on its memory, and the runtime has settled what
  // becomes of that memory; the caller holds the imp it boots, and a boot may start from a template,
  // whose folders sit above this one
  readonly bootFresh: (fallback: Fallback) => Promise<RunningVm>;

  // runs after admission and before the launch, to make the network ready; a throw is a failed load
  readonly connect: () => Promise<void>;

  // whether the memory limit killed the VM since the caller began watching; it reads the cgroup
  readonly probeOomKill: () => boolean;
}

interface SleepPlan extends VmPlacement {
  readonly target: SnapshotPaths;
}

interface TemplateRestorePlan extends VmPlacement {
  readonly vmstate: string;
  readonly memFile: string;
  readonly hugePages: HugePages;
  readonly systemDrivePath: string;
  readonly placeholderPath: string;
  readonly diskReady: Promise<number>;
  readonly claim: Omit<Claim, 'unixMs' | 'diskBytes'>;
}

interface VmTemplates {
  readonly create: (plan: TemplateBuildPlan) => Promise<void>;
  readonly restore: (plan: TemplateRestorePlan) => Promise<RunningVm>;
}

export interface MemoryHotplug {
  readonly readGuestMemory: (handle: VmHandle) => Promise<GuestMemory>;
  readonly requestPluggedMib: (handle: VmHandle, mib: number) => Promise<void>;
}

interface StopOptions {
  readonly isGraceful: boolean;
}

// The only VM surface outside vm/.
export interface VmRuntime {
  readonly traits: VmmTraits;
  readonly bootVm: (plan: BootPlan) => Promise<RunningVm>;

  // makes the imp's cgroup ahead of a wake, so a wake that cannot have one is refused before it
  // costs another imp its RAM; throws NoJailCgroupError when a jailed VM can have none
  readonly setupCgroup: (placement: VmPlacement) => void;

  // restores the memory, or decides what its failure becomes: under 'boot' the request's
  // fresh boot, under 'fail' an UnusableMemoryError. Throws VmSurvivedError when a process of the
  // group survives, and no fallback follows it.
  readonly wakeVm: (request: WakeRequest) => Promise<WakeOutcome>;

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
  readonly adoptVms: () => Promise<readonly AdoptedVm[]>;
  readonly probeVm: (handle: VmHandle) => Promise<boolean>;
  readonly probeAgent: (handle: VmHandle, deadlineMs?: number) => Promise<boolean>;
  readonly dialAgent: (handle: VmHandle) => AgentDial;
  readonly readGuestUptimeMs: (handle: VmHandle) => Promise<number | null>;
  readonly growDisk: (handle: VmHandle, bytes: number) => Promise<void>;
  readonly hotplug: MemoryHotplug | null;
  readonly templates: VmTemplates | null;
}
