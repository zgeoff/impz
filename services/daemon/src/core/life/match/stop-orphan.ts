import { getErrorMessage } from '@impz/shared';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { AdoptedVm } from '../../../vm/runtime/vm-runtime';
import type { MatchDependencies } from './types';

// Stops a VM that no record owns, and returns whether it is gone. One that won't die may still hold
// its imp's disk.
export async function stopOrphan(
  deps: Pick<MatchDependencies, 'admission' | 'vms'>,
  name: string,
  vm: Pick<AdoptedVm, 'handle'>,
): Promise<boolean> {
  const logger = getImpdLogger('imps').with({ imp: name });

  try {
    await deps.vms.stopVm(vm.handle, { isGraceful: false });

    deps.admission.release(vm.handle.vmId);
    logger.info('killed a firecracker VM that no record owns');

    return true;
  } catch (error) {
    logger.warning('could not kill a VM that no record owns: {error}', {
      error: getErrorMessage(error),
    });

    return false;
  }
}
