import { getErrorMessage } from '@impz/shared';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { VmRunner } from '../backends/firecracker/vm-runner';
import type { ImpVmPaths } from '../storage/vm-paths';

// Stops the VMs of an imp's socket that no record owns, and says whether one is still running.
export async function stopStrays(
  runner: Pick<VmRunner, 'stopVm'>,
  label: string,
  strays: readonly number[],
  paths: ImpVmPaths,
): Promise<boolean> {
  const stopped: boolean[] = [];

  for (const stray of strays) {
    const isStopped = await stopStray(runner, label, stray, paths);

    stopped.push(isStopped);
  }

  return stopped.includes(false);
}

async function stopStray(
  runner: Pick<VmRunner, 'stopVm'>,
  label: string,
  pid: number,
  paths: ImpVmPaths,
): Promise<boolean> {
  try {
    // the handler belongs to the VM of the record, which this stop leaves
    await runner.stopVm(pid, paths, false, true);

    getImpdLogger('imps').with({ imp: label }).info('killed a firecracker VM that no record owns');

    return true;
  } catch (error) {
    getImpdLogger('imps')
      .with({ imp: label })
      .warning('could not kill a VM that no record owns: {error}', {
        error: getErrorMessage(error),
      });

    return false;
  }
}
