import type { GuestArch } from '@impz/api';
import type { OperationDefinition } from '@impz/durable';
import type { SlotAddress } from '../../../host-net/net/derive-slot-address';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { SlotLease } from '../../../platform/db/slot-lease';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { HostResources } from '../../../vm/host/host-resources';
import type { MemoryAdmission } from '../../../vm/imps-contract/memory-admission';
import type { Fallback } from '../../../vm/imps-contract/types';
import type { VmHandle } from '../../../vm/imps-contract/vm-handle';
import type { VmSurvivedError } from '../../../vm/imps-contract/vm-survived-error';
import type { HugePages } from '../../../vm/runtime';
import type { BootParams } from '../../../vm/runtime/boot-params';
import type { RunningVm, VmPlacement } from '../../../vm/runtime/vm-runtime';
import type { HostIdentity } from '../../../vm/sleep/vm-identity';
import type { ImpPaths } from '../../../vm/storage/build-imp-paths';
import type { VmConfig } from '../../../vm/vm-config';
import type { createKernelFaultReader } from '../../state/create-kernel-fault-reader';
import type { FaultWatch, FoundImpFact, ObservedImpFact, WriteWithFact } from '../../state/types';
import type { HeldRecord } from '../../turns/types';
import type { ChildVmOps } from '../boot/build-child-boot';
import type { StartHookCalls } from '../hooks/types';
import type { SlotLeases } from '../leases/create-slot-leases';
import type { ReadLease } from '../leases/read-step-lease';
import type { MemoryLoads } from '../load/types';
import type { BootTemplates, TemplateFiles } from '../templates/boot-templates';
import type { BootParent, BootVMs } from '../vms/types';

interface StartConfig extends Pick<
  VmConfig,
  | 'dns'
  | 'guestArch'
  | 'guestNetns'
  | 'hugePages'
  | 'isElasticPoolPages'
  | 'isElasticTransparentHugePages'
  | 'kernelPath'
> {
  readonly bootReservePercent: number;
  readonly bootTemplates: boolean;
}

export interface NewStartOptions {
  readonly isResumed?: boolean;
  readonly signal?: AbortSignal | undefined;

  // Aborted when impd begins to stop. A boot that fails after that writes nothing on the row, so
  // the next start boots the imp.
  readonly stopping?: AbortSignal | undefined;

  // answers what commits with the record of a boot that started and failed
  readonly prepareFailure?: (error: unknown) => Promise<WriteWithFact>;
}

// What the guest of a cold boot attaches to: a boot template's restore takes a `claiming` lease
// that its claim opens, and the kernel's boot takes an `open` one.
export type ColdBootLeasePurpose = 'template' | 'kernel';

export interface Starts extends Pick<ChildVmOps, 'prepareChildBoot' | 'finishChildBoot'> {
  // Returns an imp that runs as it is, wakes one that sleeps, and boots any other cold. One that is
  // refused stays as it was.
  readonly startImp: (imp: HeldRecord) => Promise<HeldRecord>;

  // A start that is refused before it launches leaves the row as it was, and its caller takes the
  // new imp away again.
  readonly startNewImp: (
    imp: HeldRecord,
    diskReady: Promise<unknown>,
    options: NewStartOptions,
  ) => Promise<HeldRecord>;

  // the boot of a wake that gave up on its memory, and the record of it
  readonly startFallback: (imp: HeldRecord) => Promise<RunningVm>;
  readonly writeFallback: (
    imp: HeldRecord,
    vm: RunningVm,
    boot: Readonly<{ reason: string; fallback: Fallback }>,
  ) => Promise<HeldRecord>;
}

export interface ColdMemory {
  readonly memoryMib: number;
  readonly maxMemoryMib: number;
}

export interface ColdPages {
  readonly hugePages: HugePages;

  // the pages of an elastic imp that the huge page pool has no room for
  readonly pickOffPool?: () => HugePages;
}

export interface ColdRequestDeps<Imp extends ColdMemory> {
  readonly config: { readonly bootReservePercent: number };
  readonly probeUffdDevice: () => boolean;
  readonly getPoolCharge: (
    imp: Imp,
    pages: HugePages,
  ) => Readonly<{ hugePagesMib: number; elasticPoolMib?: number }>;
}

export interface BootPlan extends VmPlacement {
  readonly vmId: string;
  readonly parent?: BootParent;
  readonly replacedVM?: string;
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

  // resolves once the imp's disk exists, for a caller that creates it while the VM launches; a boot
  // without it takes the disk as it is
  readonly diskReady?: Promise<unknown>;
}

export interface BootOperationDeps {
  // the calls on the VM, whose runtime is built after this operation
  readonly findVMs: () => BootVMs;
  readonly findAddress: (slot: number) => SlotAddress;

  // the lease that a step attaches its VM to, by its ID, or by slot for a boot that an older impd
  // stored
  readonly readLease: ReadLease;
  readonly admitRecovered: (params: BootParams, signal: AbortSignal) => Promise<void>;

  // resolves when the imp's disk exists; at once when no disk is pending, as after a restart
  readonly awaitDisk: (impId: string) => Promise<unknown>;
}

export interface BootOperation {
  readonly definition: OperationDefinition<BootParams, ImpTransaction>;

  // the host steps of the boot that ran in this process, by operation
  readonly readTimings: (operationId: string) => Readonly<Record<string, number>>;

  // the survivor that a failed undo found, and the error that a step threw, which only this process
  // knows: a boot that a restart cut has neither, and its row says what happened
  readonly findSurvivor: (operationId: string) => VmSurvivedError | undefined;
  readonly findFailure: (operationId: string) => Error | undefined;
  readonly removeRecords: (operationId: string) => void;
}

export interface Boots {
  readonly definitions: readonly BootOperation['definition'][];

  // boots a VM on the NIC and the link of the slot's lease, which the boot's steps read again by
  // its ID
  readonly bootVM: (plan: BootPlan, lease: SlotLease) => Promise<RunningVm>;
}

export interface StartDependencies {
  readonly db: ImpDatabase;
  readonly config: StartConfig;
  readonly identity: HostIdentity;
  readonly host: Pick<HostResources, 'hostLoad' | 'memoryLimit'>;
  readonly probeUffdDevice: () => boolean;
  readonly probeTransparentHugePages: () => boolean;
  readonly boots: Pick<Boots, 'bootVM'>;
  readonly loads: Pick<MemoryLoads, 'wakeVM'>;
  readonly templates: BootTemplates | null;
  readonly admission: Pick<MemoryAdmission, 'admit' | 'endStart'>;
  readonly diskBudget: { readonly requireRoom: (bytes: number) => Promise<void> };
  readonly faults: Pick<ReturnType<typeof createKernelFaultReader>, 'findEnd'>;
  readonly kernelOops: FaultWatch;
  readonly guestNetwork: Pick<
    SlotLeases,
    'readImpLease' | 'releaseSlot' | 'findLease' | 'closeLease' | 'setupSlot'
  >;

  readonly startHooks: Pick<StartHookCalls, 'requireStart' | 'runAfterStart'>;

  readonly findAddress: (slot: number) => SlotAddress;
  readonly findPaths: (impID: string) => ImpPaths;

  // the image whose files an imp's disk came from, by their ID
  readonly readImage: (
    filesID: string,
  ) => Promise<{ readonly ref: string; readonly arch: GuestArch } | undefined>;

  // impd is on its way out, so no start begins
  readonly isStopping: () => boolean;

  // resumes the guest of a sleeping imp, or boots the imp when its memory can't load
  readonly wakeImp: (imp: HeldRecord) => Promise<HeldRecord>;

  // ends the VM that the row still names, by force
  readonly stopVM: (imp: HeldRecord) => Promise<void>;

  // drops the memory and every template that the imp holds, but the one that its next boot restores
  readonly dropMemory: (impID: string, kept: TemplateFiles | null) => Promise<void>;

  // The same with nothing kept, for a row that changes with it: the write that it returns runs in
  // the row's transaction, so no restart finds one without the other.
  readonly prepareMemoryDrop: (impID: string) => Promise<WriteWithFact>;

  // keeps the memory of a VM that won't die charged to its imp
  readonly holdSurvivor: (imp: HeldRecord, vmID: string, pages: HugePages | undefined) => void;

  // begins the measurements of a guest that just started
  readonly observeGuest: (imp: HeldRecord, handle: VmHandle) => Promise<void>;
  readonly updateState: (
    imp: HeldRecord,
    change: Readonly<FoundImpFact | ObservedImpFact>,
    writeAlso?: WriteWithFact,
  ) => Promise<HeldRecord>;
}
