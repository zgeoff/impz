import type { Operation } from '@impz/durable';
import * as z from 'zod';
import { VmSurvivedError } from '../../drivers/vm/vm-survived-error';
import { buildStoppingRefusal } from '../../errors/build-stopping-refusal';
import { RefusalError } from '../../errors/refusal-error';
import type { SleepVMs } from '../vms/types';
import { SleepOomKillError } from './sleep-oom-kill-error';
import { FORCED_SLEEP_KIND } from './sleep-params';
import type { SleepCalls, SleepOperation } from './types';

interface SettleDeps {
  readonly sleep: Pick<SleepOperation, 'findFailure' | 'findSurvivor' | 'readTimings'>;
  readonly vms: Pick<SleepVMs, 'removeRecord'>;
  readonly calls: Pick<SleepCalls, 'readOomKills'>;
}

interface FinishedSleep {
  readonly operation: Operation;
  readonly impID: string;
  readonly vmID: string;
  readonly pid: number;
}

const OomRecordSchema = z.object({ oomKills: z.number() });

// what the finished sleep says: its timings, or the error of the step that ended it
export function settleSleep(
  deps: Readonly<SettleDeps>,
  finished: Readonly<FinishedSleep>,
): Readonly<Record<string, number>> {
  const operation = finished.operation;
  const operationId = operation.id;

  if (operation.state === 'succeeded') {
    return deps.sleep.readTimings(operationId);
  }

  if (
    operation.kind === FORCED_SLEEP_KIND &&
    (operation.state === 'running' || operation.state === 'queued')
  ) {
    throw new RefusalError(buildStoppingRefusal());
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
    throw new VmSurvivedError(finished.pid, message, finished.vmID);
  }

  // the VM is gone, so its record goes whether or not the snapshot landed in place; a stop that
  // failed keeps it
  const stop = operation.steps.find((step) => step.name === 'stop');

  if (stop?.state === 'succeeded') {
    deps.vms.removeRecord(finished.vmID);
  }

  const failure = deps.sleep.findFailure(operationId) ?? new Error(message);
  const kills = deps.calls.readOomKills(finished.impID);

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
