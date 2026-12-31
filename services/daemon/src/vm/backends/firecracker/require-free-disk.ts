import { VmSurvivedError } from '../../../core/drivers/vm/vm-survived-error';
import { readStartTicks } from '../../../platform/process/read-stat-fields';
import type { ImpVmPaths } from '../../storage/vm-paths';
import { readGroupRecord } from './group-record';
import { readLaunchStartTicks } from './read-launch-start-ticks';
import {
  listFirecrackers,
  listPageHandlers,
  probeProcessAlive,
  readPidFile,
} from './start-firecracker';
import { readHandlerState } from './start-uffd-handler';

export function requireFreeDisk(
  paths: Readonly<ImpVmPaths>,
  procRoot: string,
  firecrackerBin: string,
): void {
  const previous = readGroupRecord(paths);
  const handler = readHandlerState(paths, procRoot);
  const recorded = previous?.pageHandler;

  const live = listFirecrackers(procRoot, false, firecrackerBin).find(
    (vm) => vm.apiSocket === paths.apiSocket,
  );

  const vmm = previous?.vmm ?? null;
  const legacyPid = vmm === null ? readPidFile(paths.pidFile) : null;

  if (legacyPid !== null && probeProcessAlive(legacyPid, paths.apiSocket, procRoot, 'legacy')) {
    throw new VmSurvivedError(legacyPid, 'the disk is still in use', previous?.vmId);
  }

  const survivor =
    live?.pid ??
    listPageHandlers(paths.uffdSocket, procRoot)[0] ??
    (handler.state === 'alive' ? handler.pid : null) ??
    (recorded &&
    readStartTicks(recorded.pid, procRoot) === recorded.startTicks &&
    probeProcessAlive(recorded.pid, paths.uffdSocket, procRoot)
      ? recorded.pid
      : null) ??
    (previous !== null &&
    vmm !== null &&
    readLaunchStartTicks(vmm.pid, procRoot, previous.vmId) === vmm.startTicks
      ? vmm.pid
      : null);

  if (survivor !== null) {
    throw new VmSurvivedError(survivor, 'a process of the previous VM still runs', previous?.vmId);
  }
}
