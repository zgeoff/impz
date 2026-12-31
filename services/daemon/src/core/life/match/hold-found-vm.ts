import type { AdoptedVm } from '../../../vm/runtime/vm-runtime';
import type { HeldRecord } from '../../turns/types';
import type { MatchDependencies } from './types';

// A VM that will not stop may hold the disk, so the imp goes to error and its row names the VM: a
// later stop finds it, even after a second restart.
export function holdFoundVM(
  deps: Pick<MatchDependencies, 'holdSurvivor' | 'updateState'>,
  imp: HeldRecord,
  vm: Pick<AdoptedVm, 'handle'>,
  error: string,
): Promise<HeldRecord> {
  deps.holdSurvivor(imp, vm.handle.vmId);

  if (imp.state === 'error' && imp.vmId === vm.handle.vmId) {
    return Promise.resolve(imp);
  }

  return deps.updateState(imp, { kind: 'failed', survivor: vm.handle.vmId, error });
}
