import type { Clock } from '@zgeoff/std';
import { VmSurvivedError } from '../../imps-contract/vm-survived-error';
import { readGroupRecord } from './group-record';
import { readLaunchStartTicks } from './read-launch-start-ticks';
import { requireFreeDisk } from './require-free-disk';
import {
  isImpVm,
  listFirecrackers,
  probeListening,
  probeProcessAlive,
  readPidFile,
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

  const pid =
    record.vmm?.pid ??
    readPidFile(paths.pidFile) ??
    listFirecrackers(procRoot).find((vm) => vm.apiSocket === paths.apiSocket)?.pid;

  const startTicks = pid === undefined ? null : readLaunchStartTicks(pid, procRoot, record);

  if (pid === undefined || startTicks === null) {
    requireFreeDisk(paths, procRoot);

    return null;
  }

  const deadline = clock.now() + 3000;

  while (
    !probeProcessAlive(pid, paths.apiSocket, procRoot) ||
    !(await probeListening(paths.apiSocket))
  ) {
    if (clock.now() >= deadline || readLaunchStartTicks(pid, procRoot, record) !== startTicks) {
      throw new VmSurvivedError(pid, 'the interrupted VM did not open its API', plan.vmId);
    }

    await clock.sleep(2);
  }

  const [candidate, ...strays] = listFirecrackers(procRoot).filter(
    (vm) => vm.apiSocket === paths.apiSocket,
  );

  if (
    candidate?.pid !== pid ||
    strays.length > 0 ||
    !isImpVm(candidate.owner, record.impId, record.jailUid) ||
    startTicks !== readLaunchStartTicks(pid, procRoot, record) ||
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
