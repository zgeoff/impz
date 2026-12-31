import type { VmHandle } from '../../../vm/imps-contract/vm-handle';
import { VmSurvivedError } from '../../../vm/imps-contract/vm-survived-error';
import type { SleepsDependencies } from './types';

interface FailedVMReads {
  readonly vms: Pick<SleepsDependencies['vms'], 'probeVm' | 'probeVmGone'>;
}

// What failed work left of the VM that it paused. An `unsettled` one may still hold the disk: it
// would not stop, or a missing group or an unreadable owner hides it.
export async function readFailedVM(
  deps: FailedVMReads,
  impID: string,
  handle: VmHandle,
  error: unknown,
): Promise<'gone' | 'running' | 'unsettled'> {
  if (error instanceof VmSurvivedError) {
    return 'unsettled';
  }

  const isAlive = await deps.vms.probeVm(handle);

  if (isAlive) {
    return 'running';
  }

  return deps.vms.probeVmGone(impID, handle.vmId) ? 'gone' : 'unsettled';
}
