import type { Connection, HostFacts, ImpID, SlotLease } from '../../tables/types';

type VmPhase = 'gone' | 'launched' | 'loaded' | 'running' | 'paused' | 'unresponsive';

// what the core read in the notes of the saved memory
interface PlannedMemory {
  readonly folder: string;
  readonly systemDrive: string;
  readonly diskPath: string;
}

interface VmPlan {
  readonly vmID: string;
  readonly impID: ImpID;
  readonly disk: string;
  readonly lease: SlotLease;
  readonly vcpus: number;
  readonly memoryMib: number;
  readonly maxMemoryMib: number;
  readonly cpuLimit: number | null;
  readonly cpuWeight: number;
  readonly hostname: string;

  // a cold boot then gives the guest an identity of its own; a wake uses setIdentity
  readonly needsNewIdentity: boolean;
  readonly pages: 'host' | 'huge';

  // null for a cold boot
  readonly memory: PlannedMemory | null;
}

interface Identity {
  readonly claimID: string;
  readonly hostname: string;
  readonly machineID: string;
}

interface GuestFacts {
  readonly bootID: string;
  readonly agentVersion: string;
}

interface GuestMemory {
  readonly pluggedMib: number;
  readonly requestedMib: number;
  readonly availableMib: number;
  readonly swapInMibPerS: number | null;
}

interface ElasticMemory {
  readonly setMemoryMib: (vmID: string, mib: number) => Promise<void>;
  readonly readGuestMemory: (vmID: string) => Promise<GuestMemory>;
}

interface TemplatePlan extends Pick<VmPlan, 'vmID' | 'vcpus' | 'memoryMib'> {
  readonly pages: VmPlan['pages'] | 'transparent';
  readonly folder: string;
}

interface TemplateDisk {
  readonly path: string;
  readonly bytes: number;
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

// Guests that wait, booted, for a disk. Neither call is safe to repeat, so the core sends each once
// for a VM. When one was cut, it stops that VM, and the work that asked decides what comes next.
export interface VmTemplates {
  // Boots a guest with a link and a placeholder disk of the driver's own, writes its memory into the
  // folder, and ends the VM. A failed build leaves a VM only when that VM won't die.
  readonly build: (plan: TemplatePlan) => Promise<void>;

  // returns how long each part took, in milliseconds
  readonly claim: (
    vmID: string,
    disk: TemplateDisk,
    identity: TemplateIdentity,
  ) => Promise<Readonly<Record<string, number>>>;
}

interface VmStopOptions {
  readonly isGraceful: boolean;
}

interface FoundVm {
  readonly vmID: string;

  // null for a template
  readonly impID: ImpID | null;
}

export interface FoundMemoryVm extends FoundVm {
  readonly socketImpID?: ImpID;
}

// Each call names its VM by an ID that is never used twice, and all but those of `templates` are safe
// to repeat.
export interface VmDriver {
  readonly launch: (plan: VmPlan) => Promise<void>;
  readonly boot: (vmID: string) => Promise<void>;

  // the memory that the plan names
  readonly loadMemory: (vmID: string) => Promise<void>;
  readonly resume: (vmID: string) => Promise<void>;
  readonly pause: (vmID: string) => Promise<void>;
  readonly writeMemory: (vmID: string, folder: string, base: string | null) => Promise<void>;

  // gives up after 15 s
  readonly waitForGuest: (vmID: string) => Promise<GuestFacts>;
  readonly setIdentity: (vmID: string, identity: Identity) => Promise<void>;

  // ends by itself after 10 s
  readonly freeze: (vmID: string) => Promise<void>;

  // Leaves the guest thawed in any case. held: it was frozen until this call. expired: it had thawed
  // itself. unknown: an older agent, and the core's clock decides.
  readonly thaw: (vmID: string) => Promise<'held' | 'expired' | 'unknown'>;

  // makes the guest's file system fill its disk
  readonly growDisk: (vmID: string, bytes: number) => Promise<void>;
  readonly elastic: ElasticMemory | null;
  readonly templates: VmTemplates | null;
  readonly dial: (vmID: string) => Promise<Connection>;
  readonly inspect: (vmID: string) => Promise<VmPhase>;

  // survived: the process won't die, so nothing may boot on its disk
  readonly stop: (vmID: string, options: VmStopOptions) => Promise<'stopped' | 'survived'>;
  readonly listVMs: () => Promise<readonly FoundVm[]>;

  // A launch record may exist before the process starts or after it ends.
  readonly listMemoryVMs: () => Promise<readonly FoundMemoryVm[]>;
  readonly readFacts: () => HostFacts;
}

export type VmOperations = Pick<
  VmDriver,
  'listMemoryVMs' | 'listVMs' | 'inspect' | 'pause' | 'resume' | 'stop'
>;
