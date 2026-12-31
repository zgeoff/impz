import type { HostTapGuestNetwork } from '../../../host-net/leases/create-host-tap-guest-network';
import type { SlotAddress } from '../../../host-net/net/derive-slot-address';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { HostResources } from '../../../vm/host/host-resources';
import type { MemoryAdmission } from '../../../vm/imps-contract/memory-admission';
import type { VmHandle } from '../../../vm/imps-contract/vm-handle';
import type { HugePages } from '../../../vm/runtime';
import type { VmRuntime } from '../../../vm/runtime/vm-runtime';
import type { HostIdentity } from '../../../vm/sleep/vm-identity';
import type { ImpPaths } from '../../../vm/storage/build-imp-paths';
import type { BootTemplates } from '../../../vm/templates/boot-templates';
import type { VmConfig } from '../../../vm/vm-config';
import type { createKernelFaultReader } from '../../state/create-kernel-fault-reader';
import type { FaultWatch, ObservedImpFact, WriteWithFact } from '../../state/types';
import type { HeldRecord } from '../../turns/types';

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

export interface StartDependencies {
  readonly db: ImpDatabase;
  readonly config: StartConfig;
  readonly identity: HostIdentity;
  readonly host: Pick<HostResources, 'hostLoad' | 'memoryLimit'>;
  readonly probeUffdDevice: () => boolean;
  readonly probeTransparentHugePages: () => boolean;
  readonly vms: Pick<VmRuntime, 'bootVm' | 'wakeVm'>;
  readonly templates: BootTemplates | null;
  readonly admission: Pick<MemoryAdmission, 'admit' | 'endStart'>;
  readonly diskBudget: { readonly requireRoom: (bytes: number) => Promise<void> };
  readonly faults: Pick<ReturnType<typeof createKernelFaultReader>, 'findEnd'>;
  readonly kernelOops: FaultWatch;
  readonly guestNetwork: Pick<
    HostTapGuestNetwork,
    'readImpLease' | 'releaseSlot' | 'findLease' | 'closeLease' | 'setupSlot'
  >;

  readonly egress: {
    readonly requireImp: (impID: string) => Promise<void>;
    readonly addSlot: (slot: number) => Promise<void>;
  };

  readonly findAddress: (slot: number) => SlotAddress;
  readonly findPaths: (impID: string) => ImpPaths;

  // impd is on its way out, so no start begins
  readonly isStopping: () => boolean;

  // ends the VM that the row still names, by force
  readonly stopVM: (imp: HeldRecord) => Promise<void>;
  readonly dropMemory: (impID: string) => Promise<void>;

  // keeps the memory of a VM that won't die charged to its imp
  readonly holdSurvivor: (imp: HeldRecord, vmID: string, pages: HugePages | undefined) => void;

  // begins the measurements of a guest that just started
  readonly observeGuest: (imp: HeldRecord, handle: VmHandle) => Promise<void>;
  readonly updateState: (
    imp: HeldRecord,
    change: Readonly<ObservedImpFact>,
    writeAlso?: WriteWithFact,
  ) => Promise<HeldRecord>;
}
