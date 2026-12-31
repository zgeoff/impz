import { getErrorMessage } from '@impz/shared';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { AdoptedVm } from '../../../vm/runtime/vm-runtime';
import { readVmIdentity } from '../../../vm/sleep/vm-identity';
import type { HeldRecord } from '../../turns/types';
import { getPoolChargeMib } from '../start/get-pool-charge-mib';
import { readElasticPoolMib } from '../start/read-elastic-pool-mib';
import type { MatchDependencies, MatchTurns } from './types';

type PausedVMDependencies = Pick<
  MatchDependencies,
  'admission' | 'adoptedHandles' | 'config' | 'findPaths' | 'host' | 'vms'
> &
  Pick<MatchTurns, 'tryWithImp'>;

export interface PausedVMs {
  readonly isWaiting: (impID: string) => boolean;

  // resumes the VM once admission has its RAM; one that is refused stays paused and waits
  readonly resume: (imp: HeldRecord, vm: AdoptedVm) => Promise<void>;
  readonly retry: () => Promise<void>;
  readonly forget: (impID: string) => void;
}

// The guests that a cut sleep left paused, and that wait for their RAM
export function createPausedVMs(deps: PausedVMDependencies): PausedVMs {
  const waiting = new Map<string, AdoptedVm>();

  const resume = async (imp: HeldRecord, vm: AdoptedVm): Promise<void> => {
    try {
      await admitPausedVM(deps, imp, vm);
    } catch (error) {
      if (waiting.get(imp.id) === vm) {
        return;
      }

      waiting.set(imp.id, vm);

      getImpdLogger('imps')
        .with({ imp: imp.name })
        .warning('could not admit its paused VM: {error}; it stays paused', {
          error: getErrorMessage(error),
        });

      return;
    }

    if ((await vm.resume()) === 'running') {
      waiting.delete(imp.id);
    }
  };

  return {
    isWaiting: (impID) => waiting.has(impID),
    resume,
    retry: async () => {
      for (const [id, vm] of waiting) {
        await deps.tryWithImp(id, async (imp) => {
          const adopted = deps.adoptedHandles.get(id);

          if (
            imp?.state !== 'running' ||
            imp.vmId !== vm.handle.vmId ||
            adopted?.vmId !== imp.vmId ||
            adopted.hasLiveStrays === true
          ) {
            waiting.delete(id);

            return;
          }

          const phase = await deps.vms.readVmPhase(vm.handle);

          if (phase === 'paused') {
            await resume(imp, vm);
          } else if (phase !== 'unresponsive') {
            waiting.delete(id);
          }
        });
      }
    },
    forget: (impID) => {
      waiting.delete(impID);
    },
  };
}

async function admitPausedVM(
  deps: PausedVMDependencies,
  imp: HeldRecord,
  vm: AdoptedVm,
): Promise<void> {
  const recorded = readVmIdentity(deps.findPaths(imp.id));

  const elasticPoolMib = await readElasticPoolMib(deps, imp, recorded?.hugePages, vm.handle);

  await deps.admission.admit({
    vmId: vm.handle.vmId,
    handle: vm.handle,
    id: imp.id,
    name: imp.name,
    reserveMib: deps.config.wakeReserveMib,
    maySleepImps: false,
    memoryMib: imp.maxMemoryMib,
    hugePagesMib: getPoolChargeMib(imp, recorded?.hugePages),
    ...(elasticPoolMib !== undefined && { elasticPoolMib }),
  });
}
