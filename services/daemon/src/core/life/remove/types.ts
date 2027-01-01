import type { ImpDatabase } from '../../../platform/db/open-database';
import type { CpuCgroups, MemoryWarm } from '../../../vm/runtime';
import type { ImpPaths } from '../../../vm/storage/build-imp-paths';
import type { StorageBackend } from '../../../vm/storage/storage-backend';
import type { DiskOperations } from '../../drivers/disk/types';
import type { VmDriver } from '../../drivers/vm/types';
import type { MemoryAdmission } from '../../host-memory/memory-admission';
import type { UseTracker } from '../../uses/create-use-tracker';
import type { SlotLeases } from '../leases/create-slot-leases';

// What ends every VM of an imp, and proves each one gone
export interface VMRemovalCalls {
  readonly admission: Pick<MemoryAdmission, 'listChargedVMs' | 'release'>;
  readonly vms: Pick<VmDriver, 'listMemoryVMs' | 'probeVmGone' | 'removeJail' | 'stopVm'>;
  readonly cgroups: Pick<CpuCgroups, 'remove'>;
  readonly tracker: Pick<UseTracker, 'endVm'>;
  readonly memoryWarm: Pick<MemoryWarm, 'stop'> | null;

  // the VMs that the startup adoption found, by imp ID
  readonly adoptedHandles: ReadonlyMap<string, { readonly vmId: string }>;
}

export interface DiskRemovalCalls {
  readonly db: ImpDatabase;
  readonly storage: Pick<StorageBackend, 'removeImpDisk'>;
  readonly findPaths: (impId: string) => Pick<ImpPaths, 'directory' | 'snapshotDir'>;
  readonly priorityNames: Map<string, string>;
}

export interface ImpRemovalCalls extends VMRemovalCalls, DiskRemovalCalls {
  readonly guestNetwork: Pick<SlotLeases, 'leaveSlot'>;
}

export interface ParkedEntry {
  readonly id: string;
  readonly kind: string;
  readonly params: unknown;
  readonly targetId: string | null;
  readonly canRetry: boolean;
  readonly impIds: readonly string[];
}

export interface RemovalCalls extends ImpRemovalCalls {
  readonly now: () => number;
  readonly listParked: () => readonly ParkedEntry[];
  readonly disk: Pick<DiskOperations, 'dropStage'>;
}
