import type { Clock } from '@zgeoff/std';
import { readStartTicks } from '../../../platform/process/read-stat-fields';
import { VmSurvivedError } from '../../imps-contract/vm-survived-error';
import { readGroupRecord } from './group-record';
import { requireFreeDisk } from './require-free-disk';
import {
  isImpVm,
  listFirecrackers,
  probeListening,
  probeProcessAlive,
  readPidFile,
  readVmOwner,
} from './start-firecracker';
import { stopUffdHandler } from './start-uffd-handler';
import type { LaunchPlan } from './types';

export async function recoverLaunch(
  plan: Readonly<LaunchPlan>,
  procRoot: string,
  clock: Pick<Clock, 'sleep' | 'now'>,
) {
  const paths = plan.paths;
  const record = readGroupRecord(paths);

  if (record?.vmId !== plan.vmId || record.stage !== undefined) {
    requireFreeDisk(paths, procRoot);

    return null;
  }

  const candidates = listFirecrackers(procRoot).filter((vm) => vm.apiSocket === paths.apiSocket);
  const pid = record.vmm?.pid ?? readPidFile(paths.pidFile) ?? candidates[0]?.pid;

  if (pid === undefined || !probeProcessAlive(pid, paths.apiSocket, procRoot)) {
    requireFreeDisk(paths, procRoot);

    return null;
  }

  const ticks = readStartTicks(pid, procRoot);
  const deadline = clock.now() + 3000;

  while (!(await probeListening(paths.apiSocket))) {
    if (clock.now() >= deadline || !probeProcessAlive(pid, paths.apiSocket, procRoot)) {
      throw new VmSurvivedError(pid, 'the interrupted VM did not open its API', plan.vmId);
    }

    await clock.sleep(2);
  }

  if (
    ticks === null ||
    ticks !== readStartTicks(pid, procRoot) ||
    (record.vmm !== null && record.vmm.startTicks !== ticks) ||
    candidates.some((vm) => vm.pid !== pid) ||
    !isImpVm(readVmOwner(pid, procRoot), record.impId, record.jailUid) ||
    readGroupRecord(paths)?.vmId !== record.vmId
  ) {
    throw new VmSurvivedError(pid, 'cannot identify the interrupted VM', plan.vmId);
  }

  // The load cannot have started until the launch finished. An interrupted handler
  // start can leave its descriptors open even before its pid file exists.
  if (plan.hasPageHandler) {
    await stopUffdHandler(paths, procRoot, record.pageHandler);
  }

  return { pid, launchedAtMs: record.launchedAtMs };
}
