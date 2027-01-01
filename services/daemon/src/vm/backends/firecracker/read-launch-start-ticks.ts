import { VmSurvivedError } from '../../../core/drivers/vm/vm-survived-error';
import { readStartTicks } from '../../../platform/process/read-stat-fields';

export function readLaunchStartTicks(pid: number, procRoot: string, vmId: string): number | null {
  try {
    return readStartTicks(pid, procRoot, true);
  } catch {
    throw new VmSurvivedError(pid, 'cannot read the launch process identity', vmId);
  }
}
