import { readStartTicks } from '../../../platform/process/read-stat-fields';
import { VmSurvivedError } from '../../imps-contract/vm-survived-error';
import type { ImpVmPaths } from '../../storage/vm-paths';
import type { GroupRecord } from './group-record';
import { readGroupRecord } from './group-record';
import { readLaunchStartTicks } from './read-launch-start-ticks';
import {
  listFirecrackers,
  listPageHandlers,
  probeProcessAlive,
  readPidFile,
} from './start-firecracker';
import { readHandlerState } from './start-uffd-handler';

export function requireFreeDisk(paths: Readonly<ImpVmPaths>, procRoot: string): void {
  const previous = readGroupRecord(paths);
  const handler = readHandlerState(paths, procRoot);
  const recorded = previous?.pageHandler;
  const live = listFirecrackers(procRoot).find((vm) => vm.apiSocket === paths.apiSocket);

  const survivor =
    live?.pid ??
    listPageHandlers(paths.uffdSocket, procRoot)[0] ??
    (handler.state === 'alive' ? handler.pid : null) ??
    (recorded &&
    readStartTicks(recorded.pid, procRoot) === recorded.startTicks &&
    probeProcessAlive(recorded.pid, paths.uffdSocket, procRoot)
      ? recorded.pid
      : null) ??
    readLiveLaunchPid(previous, paths, procRoot);

  if (survivor !== null) {
    throw new VmSurvivedError(survivor, 'a process of the previous VM still runs', previous?.vmId);
  }
}

function readLiveLaunchPid(
  record: Readonly<GroupRecord> | null,
  paths: Readonly<ImpVmPaths>,
  procRoot: string,
): number | null {
  if (record === null) {
    return null;
  }

  const pid = record.vmm?.pid ?? (record.stage === undefined ? readPidFile(paths.pidFile) : null);

  if (pid === null) {
    return null;
  }

  return readLaunchStartTicks(pid, procRoot, record) === null ? null : pid;
}
