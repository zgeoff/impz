import { getErrorMessage } from '@impz/shared';
import type { ImpRecord } from '../../../platform/db/list-imps';
import type { CpuCgroups, MemoryWarm } from '../../../vm/runtime';
import { findImpHandle } from '../../drivers/vm/find-imp-handle';
import type { VmDriver } from '../../drivers/vm/types';
import type { createKernelFaultReader } from '../../state/create-kernel-fault-reader';
import type { ObservedImpFact } from '../../state/types';
import type { UseTracker } from '../../uses/create-use-tracker';

interface VMStopDeps {
  readonly vms: Pick<VmDriver, 'stopVm'>;
  readonly cgroups: Pick<CpuCgroups, 'remove'>;
  readonly faults: Pick<
    ReturnType<typeof createKernelFaultReader>,
    'readVMEndFact' | 'rememberStartup' | 'sampleKernelFault'
  >;
  readonly tracker: Pick<UseTracker, 'endVm'>;
  readonly inners: { readonly forget: (id: string) => void };
  readonly memoryWarm: Pick<MemoryWarm, 'stop'> | null;
  readonly dropMemory: (impID: string) => Promise<void>;

  // keeps the memory of a VM that would not stop
  readonly holdSurvivor: (imp: ImpRecord) => void;
}

export interface VMStops {
  // stops the VM at once, with no word to its guest, and changes nothing else of the imp
  readonly stopVM: (imp: ImpRecord) => Promise<void>;

  // Stops the VM, drops the memory that the imp slept on, and returns what the row becomes. With a
  // trigger, the guest gets no time to end its work.
  readonly observeStop: (
    imp: ImpRecord,
    recovering: boolean,
    trigger?: string,
  ) => Promise<ObservedImpFact>;

  // stops the VM of an imp whose disk a restore replaces; it throws when the VM survives
  readonly haltForRestore: (imp: ImpRecord) => Promise<ObservedImpFact>;
}

export function createVMStops(deps: VMStopDeps): VMStops {
  const stopImpGroup = async (imp: ImpRecord, isGraceful: boolean): Promise<void> => {
    const handle = findImpHandle(imp);

    if (handle !== null) {
      await deps.vms.stopVm(handle, { isGraceful });
    }
  };

  const finishStop = async (imp: ImpRecord, trigger?: string): Promise<ObservedImpFact> => {
    await deps.cgroups.remove(imp.id);

    deps.faults.sampleKernelFault(imp);

    const fact = deps.faults.readVMEndFact(imp, {
      kind: 'stopped',
      ...(trigger !== undefined && { trigger }),
    });

    if (imp.vmId !== null) {
      deps.tracker.endVm(imp.id, imp.vmId);
    }

    deps.inners.forget(imp.id);

    return fact;
  };

  return {
    stopVM: (imp) => stopImpGroup(imp, false),
    observeStop: async (imp, recovering, trigger) => {
      if (recovering) {
        deps.faults.rememberStartup(imp);
        deps.faults.sampleKernelFault(imp);
      }

      await deps.memoryWarm?.stop(imp.id, 'stopped');

      try {
        await stopImpGroup(imp, trigger === undefined);
      } catch (error) {
        deps.holdSurvivor(imp);
        deps.inners.forget(imp.id);

        const message = `could not stop: ${getErrorMessage(error)}`;

        return { kind: 'failed', survivor: imp.vmId, error: message };
      }

      await deps.dropMemory(imp.id);

      return finishStop(imp, trigger);
    },
    haltForRestore: async (imp) => {
      await deps.memoryWarm?.stop(imp.id, 'stopped');

      await stopImpGroup(imp, false);

      return finishStop(imp, 'restore');
    },
  };
}
