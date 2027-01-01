import type { Duplex } from 'node:stream';
import type { ImpID } from '../../tables/types';
import type { VmHandle, Vmm } from './vm-handle';

// how long each part of a call took, in milliseconds
export type StepTimings = Readonly<Record<string, number>>;

// Page sizes for guest memory: the host's own, 2 MiB hugetlb pages, which restore only through a
// page handler, or the host's transparent huge pages, which a file-backed restore does not keep.
export type HugePages = 'None' | '2M' | 'Transparent';

// Facts about a hypervisor that no method sits behind. A feature with methods, such as hotplug, is
// a null field of the driver.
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

// loaded: its memory was read, and it has never run since
export type VmPhase = 'gone' | 'launched' | 'loaded' | 'running' | 'paused' | 'unresponsive';

interface CpuLimits {
  readonly limit: number | null;
  readonly weight: number;
}

// What the guest is and where its imp sits. The driver finds the paths, the jail, the cgroup and
// the binaries from the imp ID and these fields.
export interface VmPlacement {
  readonly impId: string;
  readonly slot: number;
  readonly cpu: CpuLimits;
  readonly memoryMib: number;

  // the jail user's uid and gid; null when the imp has no jail
  readonly jailUid: number | null;
}

// the part of a lease that a VM's NIC attaches to
interface VmLease {
  readonly attachment:
    | {
        readonly kind: 'netns';
        readonly netns: string;
        readonly tap: string;
        readonly hostIf: string;
      }
    | { readonly kind: 'host-tap'; readonly tap: string }
    | { readonly kind: 'datagram'; readonly slot: number; readonly attachSocket: string };
}

// the guest's end of its link
interface GuestLink {
  readonly ip: string;
  readonly gateway: string;
  readonly mac: string;
  readonly gatewayMac: string;
  readonly ip6: string | null;
  readonly gateway6: string | null;
}

interface VmProcess {
  readonly pid: number;

  // the pid alone can come round again
  readonly startTicks: number;
}

// what a page handler did since its VM launched
export interface PageHandlerStats {
  readonly faults: number;
  readonly blocks: number;
  readonly serveMs: number;
}

export interface GuestReady {
  readonly firecrackerVersion: string;
  readonly agentVersion: string;
  readonly timings: StepTimings;
  readonly bootId?: string | undefined;
  readonly guestSteps?: StepTimings | undefined;
  readonly identityReset?: string | undefined;
  readonly pageHandler?: PageHandlerStats | undefined;
}

export interface RunningVm extends GuestReady {
  readonly handle: VmHandle;
  readonly hugePages: HugePages;

  // set when the guest is a boot template's restore, which took the imp's identity
  readonly restoredFrom?: 'template';
}

export type FinishedWake = Pick<GuestReady, 'agentVersion' | 'bootId' | 'firecrackerVersion'>;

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

interface BootLaunch extends VmPlacement {
  readonly vmId: string;
  readonly readOnlyFiles: readonly string[];
  readonly netns: string | null;
}

// What a boot configures in a launched VM.
export interface BootConfig {
  readonly arch: 'x86_64' | 'arm64';
  readonly kernelPath: string;
  readonly systemDrivePath: string;
  readonly address: { readonly tap: string };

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

// A boot template's restored guest, which waits for its claim and is sent no `resumed`.
export interface ParkedGuest {
  readonly timings: StepTimings;
}

// A waiting guest booted with a link of the driver's own, so it is given the imp's link too.
interface TemplateIdentity {
  readonly id: string;
  readonly hostname: string;
  readonly ip: string;
  readonly gw: string;
  readonly ip6: string | null;
  readonly gw6: string | null;
  readonly dns: readonly string[];
  readonly mac: string;
  readonly seed: Uint8Array;
  readonly isIdentityReset: boolean;
}

interface ParkedGuestClaim {
  readonly claim: TemplateIdentity;
  readonly diskBytes: number;
}

// What a restore gives a guest that takes a new identity. The agent answers a repeat of the claim
// ID with its first answer.
export interface Reidentity {
  readonly claimId: string;
  readonly hostname: string;
  readonly machineId: string;
  readonly isHostKeyReset: boolean;
  readonly seed: Uint8Array;
}

// what a guest's agent says about its boot ID after a new identity: in its answer, and in a ping
export interface ReidentifiedGuest {
  readonly answeredBootId: string;
  readonly pingedBootId: string | undefined;
}

// What a wake runs on its VM. The core holds their order, what a restart does to each one, and when
// to undo. A call that fails on a VM throws what the VM's log says of it.
export interface VmWakes {
  // the CPU limit lifts for the load, except for a boot template's
  readonly launch: (plan: WakePlan, lease: VmLease) => Promise<StepTimings>;
  readonly inspect: (vmID: string) => Promise<VmPhase>;

  // lifts the CPU limit of a launched VM that this impd did not launch
  readonly liftLimit: (vm: PlacedVm) => void;

  // throws for the memory of a fork when the launched VM has no jail or no namespace
  readonly checkSandbox: (plan: WokenVm & Pick<WakePlan, 'fork'>, lease: VmLease) => void;
  readonly loadMemory: (plan: WakePlan, lease: VmLease) => Promise<void>;
  readonly resume: (vm: WokenVm & Pick<WakePlan, 'fork'>) => Promise<void>;

  // gives back the limit that the launch lifted
  readonly applyLimit: (vm: PlacedVm) => void;
  readonly waitForGuest: (vm: WokenVm & Pick<WakePlan, 'hugePages'>) => Promise<GuestReady>;

  // sends a boot template's guest its new identity and its disk, once it waits for them
  readonly waitForParkedGuest: (vm: WokenVm) => Promise<ParkedGuest>;
  readonly claimParkedGuest: (vm: WokenVm, request: ParkedGuestClaim) => Promise<StepTimings>;
  readonly waitForClaimedGuest: (vm: WokenVm) => Promise<GuestReady>;

  // Sends a woken guest a new identity, and is safe to send again. Throws WrongGuestError for an
  // agent that cannot take one.
  readonly claimGuest: (vm: WokenVm, identity: Reidentity) => Promise<ReidentifiedGuest>;

  // Forgets the cgroup that the launch made. A later call for the VM sets it up again.
  readonly forgetCgroup: (vmID: string) => void;
}

// where a snapshot's files go
export interface SnapshotPaths {
  readonly snapshotDir: string;
  readonly vmstate: string;
  readonly memFile: string;

  // the blocks that the page handler served before this memory file's sleep
  readonly memTouched: string;
  readonly snapshotMeta: string;
}

// a Diff writes only the pages dirtied since the load, so its memory file must already hold the rest
export type SnapshotType = 'Full' | 'Diff';

export interface SnapshotPlan {
  readonly type: SnapshotType;

  // whether the diff builds on the memory that the VM woke from, which its file holds first
  readonly isOnBase: boolean;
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
  readonly removeStoppedVM: (vm: WokenVm) => Promise<void>;
}

// What a restore must match, read from the memory's snapshot metadata.
export interface MemoryIdentity {
  readonly vmm: Vmm;
  readonly arch: 'x86_64' | 'arm64';
  readonly vmmVersion: string;
  readonly formatVersion: string;
  readonly hostBuild: string;
  readonly cpuTemplate: string;

  // null when the metadata never recorded it, and no check compares it
  readonly cpu: { readonly model: string | null; readonly flags: string | null };
  readonly guestKernel: string;
  readonly systemDrive: string;

  // null when the metadata is from an older impd
  readonly systemDrivePath: string | null;
  readonly agentVersion: string;

  // null when the host had no IPv6 prefix, or the metadata never recorded one
  readonly ipv6Prefix: string | null;

  // null with namespaces on, where the guest's own address stays when the subnet changes; empty when
  // the metadata never recorded it, so a host tap cannot tell whether the address still fits
  readonly subnet: string | null;
  readonly pages: 'host' | 'huge' | 'transparent';
}

export type IncompatiblePart = keyof MemoryIdentity;

export type UnusableMemory =
  | { readonly code: 'none' }
  | {
      readonly code: 'incompatible';
      readonly part: IncompatiblePart;
      readonly was: string;
      readonly now: string;
    }
  | { readonly code: 'no-room'; readonly detail: string }
  | { readonly code: 'load-failed'; readonly detail: string; readonly isOomKill: boolean }
  | { readonly code: 'wrong-guest'; readonly detail: string };

export interface GuestMemory {
  // an unplug the guest cannot finish leaves plugged above requested
  readonly pluggedMib: number;
  readonly requestedMib: number;
  readonly totalMib: number;
  readonly availableMib: number;

  // the guest's cumulative writes to and reads from swap, and its major faults, since it booted;
  // absent when the guest sends none
  readonly swapOutMib?: number;
  readonly swapInMib?: number;
  readonly majorFaults?: number;
}

export interface MemoryHotplug {
  readonly readGuestMemory: (handle: VmHandle) => Promise<GuestMemory>;
  readonly requestPluggedMib: (handle: VmHandle, mib: number) => Promise<void>;
}

interface TemplatePlan {
  readonly vmID: string;
  readonly vcpus: number;
  readonly memoryMib: number;
  readonly pages: 'host' | 'huge' | 'transparent';
  readonly folder: string;
}

interface TemplateDisk {
  readonly path: string;
  readonly bytes: number;
}

// Guests that wait, booted, for a disk. Neither call is safe to repeat, so the core sends each once
// for a VM. When one was cut, it stops that VM, and the work that asked decides what comes next.
export interface VmTemplates {
  // Boots a guest with a link and a placeholder disk of the driver's own, writes its memory into the
  // folder, and ends the VM. A failed build leaves a VM only when that VM won't die.
  readonly build: (plan: TemplatePlan) => Promise<void>;
  readonly claim: (
    vmID: string,
    disk: TemplateDisk,
    identity: TemplateIdentity,
  ) => Promise<StepTimings>;
}

export interface FoundVm {
  readonly vmID: string;

  // null for a template
  readonly impID: ImpID | null;
}

export interface FoundMemoryVm extends FoundVm {
  readonly socketImpID?: ImpID;
}

// How code outside the driver reaches the guest agent: one connection to a guest port. A caller that
// gives up on a connection aborts the signal, and the dial frees what it holds for that connection.
export interface AgentDial {
  readonly connect: (port: number, signal?: AbortSignal) => Promise<Duplex>;
}

export interface StopOptions {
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

// Runs VMs, and decides nothing about an imp. A call takes its plan again, because the step that
// sends it may run in an impd that did not launch the VM. Each call names its VM by an ID that is
// never used twice, and all but those of `templates` are safe to repeat.
export interface VmDriver {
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

  // stops the whole group and removes its jail; throws VmSurvivedError when a process survives, so
  // nothing may boot on its disk
  readonly stopVm: (handle: VmHandle, options: StopOptions) => Promise<void>;

  // A launch record may exist before the process starts or after it ends.
  readonly listMemoryVMs: () => Promise<readonly FoundMemoryVm[]>;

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

  // makes the guest see its larger disk
  readonly growDisk: (handle: VmHandle, bytes: number) => Promise<void>;
  readonly hotplug: MemoryHotplug | null;

  // lets the VMs of the jail group `gid` read memory that another imp's VM wrote
  readonly setupMemoryFiles: (
    files: Pick<SnapshotPaths, 'memFile' | 'vmstate'>,
    gid: number,
  ) => Promise<void>;
  readonly templates: VmTemplates | null;

  // whether every process of a template build has exited, the ones that its records name included
  readonly probeBuildGone: (
    vmID: string,
    apiSocket: string,
    processes: readonly VmProcess[],
  ) => boolean;
}
