import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMissingProcessError, readStartTicks } from '../../../platform/process/read-stat-fields';
import { VmSurvivedError } from '../../imps-contract/vm-survived-error';
import type { GroupRecord } from './group-record';

export function readLaunchStartTicks(
  pid: number,
  procRoot: string,
  record: Readonly<GroupRecord>,
): number | null {
  try {
    const startTicks = readStartTicks(pid, procRoot, true);

    if (record.vmm !== null) {
      return startTicks === record.vmm.startTicks ? startTicks : null;
    }

    if (startTicks === null) {
      return null;
    }

    const cmdline = readFileSync(join(procRoot, String(pid), 'cmdline'), 'utf8');

    // Linux can return an empty cmdline while the launch process execs Firecracker.
    return cmdline === '' || cmdline.split('\0').includes(record.apiSocket) ? startTicks : null;
  } catch (error) {
    if (isMissingProcessError(error)) {
      return null;
    }

    throw new VmSurvivedError(pid, 'cannot read the launch process identity', record.vmId);
  }
}
