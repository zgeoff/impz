import type { Clock } from '@zgeoff/std';
import { VmSurvivedError } from '../../../core/drivers/vm/vm-survived-error';
import { VM_DEADLINES } from '../../../platform/process/vm-deadlines';
import { readGroupRecord } from './group-record';
import { readLaunchStartTicks } from './read-launch-start-ticks';
import { requireFreeDisk } from './require-free-disk';
import { isImpVm, listFirecrackers, probeListening, probeProcessAlive } from './start-firecracker';
import { stopUffdHandler } from './start-uffd-handler';
import type { LaunchPlan } from './types';

export async function recoverLaunch(
  plan: Readonly<LaunchPlan>,
  procRoot: string,
  clock: Pick<Clock, 'sleep' | 'now'>,
) {
  const paths = plan.paths;
  const record = readGroupRecord(paths);

  const readCandidates = () =>
    listFirecrackers(procRoot, false, plan.firecrackerBin).filter(
      (vm) => vm.apiSocket === paths.apiSocket,
    );

  const checkFree = () => {
    requireFreeDisk(paths, procRoot, plan.firecrackerBin);

    return null;
  };

  if (record?.vmId !== plan.vmId || record.stage !== undefined || record.stopped === true) {
    return checkFree();
  }

  // Older launches may have reached Firecracker before writing start ticks. Discover them by
  // their executable and socket instead of taking a PID file as proof of identity.
  const pid = record.vmm?.pid ?? readCandidates()[0]?.pid;
  const startTicks = pid === undefined ? null : readLaunchStartTicks(pid, procRoot, plan.vmId);

  if (
    pid === undefined ||
    startTicks === null ||
    (record.vmm !== null && record.vmm.startTicks !== startTicks)
  ) {
    return checkFree();
  }

  const deadline = clock.now() + VM_DEADLINES.launchMs;

  while (
    !probeProcessAlive(pid, paths.apiSocket, procRoot) ||
    !(await probeListening(paths.apiSocket))
  ) {
    if (readLaunchStartTicks(pid, procRoot, plan.vmId) !== startTicks) {
      return checkFree();
    }

    if (clock.now() >= deadline) {
      throw new VmSurvivedError(pid, 'the interrupted VM did not open its API', plan.vmId);
    }

    await clock.sleep(2);
  }

  const [candidate, ...strays] = readCandidates();

  if (readLaunchStartTicks(pid, procRoot, plan.vmId) !== startTicks) {
    return checkFree();
  }

  if (
    candidate?.pid !== pid ||
    strays.length > 0 ||
    !isImpVm(candidate.owner, record.impId, record.jailUid) ||
    readGroupRecord(paths)?.vmId !== record.vmId
  ) {
    throw new VmSurvivedError(pid, 'cannot identify the interrupted VM', plan.vmId);
  }

  // The load cannot have started until the launch finished. An interrupted handler
  // start can leave its descriptors open even before its pid file exists.
  if (plan.hasPageHandler) {
    await stopUffdHandler(paths, procRoot, record.pageHandler);
  }

  return { pid, startTicks, launchedAtMs: record.launchedAtMs };
}
