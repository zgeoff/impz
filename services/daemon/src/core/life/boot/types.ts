import type { ImpDatabase } from '../../../platform/db/open-database';
import type { RunningVm, VmDriver } from '../../drivers/vm/types';
import type { VmHandle } from '../../drivers/vm/vm-handle';
import type { createKernelFaultReader } from '../../state/create-kernel-fault-reader';
import type { ObservedImpFact } from '../../state/types';
import type { HeldRecord } from '../../turns/types';
import type { SleepMemory } from '../saved-memory/types';
import type { BootParent } from '../vms/types';

export interface BootDependencies {
  readonly db: ImpDatabase;
  readonly sleepMemory: Pick<SleepMemory, 'releaseTemplates'>;
  readonly faults: ReturnType<typeof createKernelFaultReader>;
  readonly vms: Pick<VmDriver, 'readVmPhase' | 'probeVm' | 'probeVmGone'>;
  readonly admission: {
    readonly release: (vmID: string) => void;
    readonly endStart: (vmID: string) => boolean;
  };
}

interface ChildBootAdmission {
  readonly isResumed: boolean;
  readonly signal?: AbortSignal | undefined;
}

interface ChildBootOptions {
  readonly reason?: string;
  readonly signal?: AbortSignal;
}

export interface ChildVmOps {
  readonly holdChildVm: (imp: HeldRecord, handle: VmHandle) => void;
  readonly haltForRestore: (imp: HeldRecord) => Promise<ObservedImpFact>;
  readonly prepareChildBoot: (
    imp: HeldRecord,
    parent: BootParent,
    skipTemplate: boolean,
    options: ChildBootAdmission,
  ) => Promise<{ readonly vmID: string; readonly launch: () => Promise<RunningVm> }>;
  readonly finishChildBoot: (
    imp: HeldRecord,
    vm: RunningVm,
    cause: 'restore' | 'start' | 'watchdog',
    reason?: string,
  ) => Promise<ObservedImpFact>;
}

export interface ChildBoot {
  readonly boot: (
    imp: HeldRecord,
    parent: BootParent,
    record: unknown,
    options?: ChildBootOptions,
  ) => Promise<ObservedImpFact | null>;
  readonly settleRestoredGuest: (
    imp: HeldRecord,
    reason?: string,
  ) => Promise<ObservedImpFact | null>;
}
