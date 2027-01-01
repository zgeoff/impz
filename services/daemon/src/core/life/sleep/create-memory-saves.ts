import type { Operation } from '@impz/durable';
import invariant from 'tiny-invariant';
import { ImpdError } from '../../../platform/errors/impd-error';
import { createSleepVMs } from '../vms/create-sleep-vms';
import { createSleepOperation } from './create-sleep-operation';
import { settleSleep } from './settle-sleep';
import { ForcedSleepParamsSchema, SleepParamsSchema } from './sleep-params';
import type { SleepParams } from './sleep-params';
import type { MemorySaves, MemorySavesDeps, SleepPlan } from './types';

export function createMemorySaves(deps: Readonly<MemorySavesDeps>): MemorySaves {
  const findVMs = createSleepVMs(deps);
  const sleep = createSleepOperation({ ...deps, findVMs });

  const queueSleep = (params: SleepParams, plan: SleepPlan) => {
    const input = {
      principal: 'impd',
      targetId: plan.impId,
      parentId: plan.parent?.operationId ?? null,
      ...(plan.parent && {
        parentStep: { name: plan.parent.step, record: { vmId: params.vmId } },
      }),
      retryKey: null,
    };

    const forced = plan.forced;

    return forced === undefined
      ? deps.findRunner().start(sleep.definition, { ...input, params })
      : deps.findRunner().start(
          sleep.forcedDefinition,
          {
            ...input,
            principal: forced.principal,
            params: ForcedSleepParamsSchema.parse({ ...params, notice: forced.notice }),
          },
          forced.check,
        );
  };

  const runQueued = async (
    operationId: string,
    params: SleepParams,
    plan: SleepPlan,
    pid: number,
  ) => {
    const operation = await runSleep(deps, operationId, plan.forced !== undefined);

    const parked = deps.findRunner().readParked(operationId);

    if (plan.forced !== undefined && parked !== null) {
      throw new ImpdError('PARKED', {
        message: 'The forced sleep is parked.',
        data: { operationId, why: parked.why },
      });
    }

    return settleSleep(
      { sleep, vms: findVMs(), calls: deps.findCalls() },
      { operation, impID: plan.impId, vmID: params.vmId, pid },
    );
  };

  return {
    definitions: [sleep.definition, sleep.forcedDefinition],
    sleepVM: async (handle, plan) => {
      const params = buildSleepParams(handle.vmId, plan);
      const vms = findVMs();

      // both throw before anything is stored: for a VM with no process, and for a cgroup that the VM
      // shares
      const pid = vms.requireProcess(params.vmId);

      vms.setupCgroup(params);
      sleep.markLive(plan.impId);

      try {
        const queued = await queueSleep(params, plan);

        try {
          return await runQueued(queued.operationId, params, plan, pid);
        } finally {
          sleep.removeRecords(queued.operationId);
        }
      } finally {
        sleep.forgetLive(plan.impId);
        vms.forgetCgroup(params.vmId);
      }
    },
  };
}

async function runSleep(
  deps: Pick<MemorySavesDeps, 'findRunner' | 'readOperation'>,
  operationId: string,
  isForced: boolean,
): Promise<Operation> {
  try {
    await deps.findRunner().run(operationId);

    const operation = await deps.readOperation(operationId);

    invariant(operation !== null, `the sleep operation ${operationId} has no row`);

    return operation;
  } catch (error) {
    if (!isForced) {
      throw error;
    }

    // The caller must leave the snapshot intact until it knows how the operation ended.
    throw new ImpdError('SERVICE_UNAVAILABLE', {
      message: 'Could not verify the forced sleep outcome.',
      cause: error,
    });
  }
}

function buildSleepParams(vmID: string, plan: SleepPlan): SleepParams {
  return SleepParamsSchema.parse({
    vmId: vmID,
    impId: plan.impId,
    slot: plan.slot,
    cpu: plan.cpu,
    memoryMib: plan.memoryMib,
    jailUid: plan.jailUid,
    target: plan.target ?? null,
    base: plan.base ?? null,
    pluggedMib: plan.pluggedMib ?? null,
    commit: plan.commit ?? null,
    ...(plan.stopHow !== undefined && { stopHow: plan.stopHow }),
  });
}
