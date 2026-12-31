import { getErrorMessage } from '@impz/shared';
import type { VmPhase } from '../../core/drivers/vm/types';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { VmRunner } from '../backends/firecracker/vm-runner';
import type { ImpVmPaths } from '../storage/vm-paths';

// The reconciler resumes a paused VM only once the row of its imp says a guest may run: a cut
// sleep or a cut wake leaves its seal landing before the guest runs.
export async function resumeAdoptedVm(
  runner: Pick<VmRunner, 'resumeVm'> & { readonly probeSharedSocket: () => boolean },
  label: string,
  pid: number,
  paths: ImpVmPaths,
): Promise<VmPhase> {
  try {
    if (runner.probeSharedSocket()) {
      return 'unresponsive';
    }

    await runner.resumeVm(pid, paths);

    getImpdLogger('imps').with({ imp: label }).info('resumed the VM a cut sleep left paused');

    return 'running';
  } catch (error) {
    getImpdLogger('imps')
      .with({ imp: label })
      .warning('could not resume its paused VM: {error}', { error: getErrorMessage(error) });

    return 'paused';
  }
}
