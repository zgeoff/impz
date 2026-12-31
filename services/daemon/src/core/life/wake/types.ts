import type { MemoryAdmission } from '../../../vm/imps-contract/memory-admission';
import type { MemoryWarm } from '../../../vm/runtime';
import type { VmRuntime } from '../../../vm/runtime/vm-runtime';
import type { createKernelFaultReader } from '../../state/create-kernel-fault-reader';
import type { HeldRecord } from '../../turns/types';
import type { MemoryLoads } from '../load/types';
import type { SleepMemory } from '../saved-memory/types';
import type { StartDependencies, Starts } from '../start/types';

interface WakeConfig extends Pick<
  StartDependencies['config'],
  'guestArch' | 'guestNetns' | 'hugePages'
> {
  readonly jailerBin: string | null;
  readonly wakeReserveMib: number;
}

export interface WakesDependencies
  extends
    Pick<
      StartDependencies,
      | 'db'
      | 'findAddress'
      | 'findPaths'
      | 'guestNetwork'
      | 'holdSurvivor'
      | 'isStopping'
      | 'kernelOops'
      | 'observeGuest'
      | 'prepareMemoryDrop'
      | 'probeUffdDevice'
      | 'readImage'
      | 'startHooks'
      | 'updateState'
    >,
    Pick<Starts, 'startFallback' | 'writeFallback'> {
  readonly config: WakeConfig;
  readonly now: () => number;
  readonly loads: Pick<MemoryLoads, 'readRefusal' | 'wakeVM'>;
  readonly vms: Pick<VmRuntime, 'setupCgroup'>;
  readonly admission: Pick<MemoryAdmission, 'admit' | 'endStart'>;
  readonly sleepMemory: Pick<SleepMemory, 'hold' | 'read' | 'release'>;

  // reads a memory file into the page cache after a sleep on 2 MiB pages
  readonly memoryWarm: Pick<MemoryWarm, 'stop'> | null;
  readonly faults: Pick<
    ReturnType<typeof createKernelFaultReader>,
    'findEnd' | 'forgetEnd' | 'readVMFault' | 'sampleKernelFault'
  >;

  // grows the file system of a guest that woke to the size of its disk
  readonly growGuestDisk: (imp: HeldRecord) => Promise<HeldRecord>;
}
