import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { GroupIndex } from '../backends/firecracker/create-group-index';
import type { VmRunner } from '../backends/firecracker/vm-runner';
import { SleepOomKillError } from '../imps-contract/sleep-oom-kill-error';
import type { VmHandle } from '../imps-contract/vm-handle';
import { VmSurvivedError } from '../imps-contract/vm-survived-error';
import type { Group } from './create-group-finder';
import type { createSleepOperation } from './create-sleep-operation';
import type { WakeDependencies } from './types';
import type { VmOperations } from './vm-operations';

interface SettleDeps {
  readonly operations: Pick<VmOperations, 'readOperation'>;
  readonly groups: GroupIndex;
  readonly runner: VmRunner;
  readonly sleep: ReturnType<typeof createSleepOperation>;
  readonly wake: WakeDependencies;
}

interface FinishedSleep {
  readonly operationId: string;
  readonly handle: VmHandle;
  readonly group: Group;
}

const OomRecordSchema = z.object({ oomKills: z.number() });

// what the finished sleep says: its timings, or the error of the step that ended it
export async function settleSleep(
  deps: Readonly<SettleDeps>,
  finished: Readonly<FinishedSleep>,
): Promise<Readonly<Record<string, number>>> {
  const operationId = finished.operationId;
  const handle = finished.handle;
  const group = finished.group;

  const operation = await deps.operations.readOperation(operationId);

  invariant(operation !== null, `the sleep operation ${operationId} has no row`);

  if (operation.state === 'succeeded') {
    // the commit landed, so the record and the jail go; a wake builds the jail again, and a failed
    // removal must not fail a sleep that landed
    deps.groups.remove(group.paths);

    await deps.runner.removeJail(group.paths).catch((error: unknown) => {
      getImpdLogger('jail').warning('jail {impId}: {error}', {
        impId: group.record.impId,
        error: getErrorMessage(error),
      });
    });

    return deps.sleep.readTimings(operationId);
  }

  const message = operation.error?.message ?? `the sleep ended ${operation.state}`;

  // an undo that failed to stop the VM leaves the operation open: the group may hold the disk
  if (operation.state === 'running') {
    throw (
      deps.sleep.findSurvivor(operationId) ??
      new VmSurvivedError(group.pid ?? 0, message, handle.vmId)
    );
  }

  // the VM is gone, so its record goes whether or not the snapshot landed in place; a stop that
  // failed keeps it
  const stop = operation.steps.find((step) => step.name === 'stop');

  if (stop?.state === 'succeeded') {
    deps.groups.remove(group.paths);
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
