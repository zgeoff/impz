import type { Operation } from '@impz/durable';
import * as z from 'zod';
import { buildStoppingError } from '../../platform/errors/build-not-found-error';
import type { GroupIndex } from '../backends/firecracker/create-group-index';
import { SleepOomKillError } from '../imps-contract/sleep-oom-kill-error';
import type { VmHandle } from '../imps-contract/vm-handle';
import { VmSurvivedError } from '../imps-contract/vm-survived-error';
import type { Group } from './create-group-finder';
import type { createSleepOperation } from './create-sleep-operation';
import { FORCED_SLEEP_KIND } from './sleep-params';
import type { WakeDependencies } from './types';

interface SettleDeps {
  readonly groups: GroupIndex;
  readonly sleep: ReturnType<typeof createSleepOperation>;
  readonly wake: WakeDependencies;
}

interface FinishedSleep {
  readonly operation: Operation;
  readonly handle: VmHandle;
  readonly group: Group;
}

const OomRecordSchema = z.object({ oomKills: z.number() });

// what the finished sleep says: its timings, or the error of the step that ended it
export function settleSleep(
  deps: Readonly<SettleDeps>,
  finished: Readonly<FinishedSleep>,
): Readonly<Record<string, number>> {
  const operation = finished.operation;
  const operationId = operation.id;
  const handle = finished.handle;
  const group = finished.group;

  if (operation.state === 'succeeded') {
    return deps.sleep.readTimings(operationId);
  }

  if (
    operation.kind === FORCED_SLEEP_KIND &&
    (operation.state === 'running' || operation.state === 'queued')
  ) {
    throw buildStoppingError();
  }

  // a VM that would not stop keeps its VM ID, whichever way the operation ended, so the imp's row
  // names it
  const survivor = deps.sleep.findSurvivor(operationId);

  if (survivor !== undefined) {
    throw survivor;
  }

  const message = operation.error?.message ?? `the sleep ended ${operation.state}`;

  // an undo that failed to stop the VM leaves the operation open: the group may hold the disk
  if (operation.state === 'running') {
    throw new VmSurvivedError(group.pid ?? 0, message, handle.vmId);
  }

  // the VM is gone, so its record goes whether or not the snapshot landed in place; a stop that
  // failed keeps it
  const stop = operation.steps.find((step) => step.name === 'stop');

  if (stop?.state === 'succeeded') {
    deps.groups.remove(group.paths, group.record);
  }

  const failure = deps.sleep.findFailure(operationId) ?? new Error(message);
  const kills = deps.wake.readOomKills(group.record.impId);

  const counted = operation.steps.flatMap((step) => {
    const record = OomRecordSchema.safeParse(step.undoRecord);

    return record.success ? [record.data.oomKills] : [];
  });

  // the first count is the one that a kill since the sleep began shows against
  if (kills !== null && counted.length > 0 && kills > Math.min(...counted)) {
    throw new SleepOomKillError(failure.message, { cause: failure });
  }

  throw failure;
}
