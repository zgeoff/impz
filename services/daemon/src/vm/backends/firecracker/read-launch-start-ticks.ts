import { readStartTicks } from '../../../platform/process/read-stat-fields';
import { VmSurvivedError } from '../../imps-contract/vm-survived-error';

export function readLaunchStartTicks(pid: number, procRoot: string, vmId: string): number | null {
  try {
    return readStartTicks(pid, procRoot, true);
  } catch {
    throw new VmSurvivedError(pid, 'cannot read the launch process identity', vmId);
  }
}
