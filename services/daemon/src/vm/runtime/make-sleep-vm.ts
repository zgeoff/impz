import type { OperationRunner } from '@impz/durable';
import invariant from 'tiny-invariant';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { ImpdError } from '../../platform/errors/impd-error';
import type { ImpCgroup } from '../backends/firecracker/cpu-cgroups';
import type { VmHandle } from '../imps-contract/vm-handle';
import type { Group } from './create-group-finder';
import type { createSleepOperation } from './create-sleep-operation';
import type { VmRuntimeDeps } from './create-vm-runtime';
import { settleSleep } from './settle-sleep';
import { ForcedSleepParamsSchema, SleepParamsSchema } from './sleep-params';
import type { VmPlacement, VmRuntime } from './vm-runtime';

interface SleepDeps extends Pick<VmRuntimeDeps, 'groups' | 'operations' | 'wake'> {
  readonly setupCgroup: (placement: VmPlacement, vmID: string) => ImpCgroup | null;
  readonly requireGroup: (handle: VmHandle) => Group;
  readonly sleep: ReturnType<typeof createSleepOperation>;
  readonly runner: OperationRunner<ImpTransaction>;
}

export function makeSleepVm(deps: Readonly<SleepDeps>): VmRuntime['sleepVm'] {
  const sleep = deps.sleep;
  const operations = deps.runner;

  return async (handle, plan) => {
    const group = deps.requireGroup(handle);

    if (group.pid === null) {
      throw new Error(`VM ${handle.vmId} has no firecracker process`);
    }

    const params = SleepParamsSchema.parse({
      vmId: handle.vmId,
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

    sleep.markLive(plan.impId, deps.setupCgroup(plan, handle.vmId));

    try {
      const input = {
        principal: 'impd',
        targetId: plan.impId,
        parentId: plan.parent?.operationId ?? null,
        ...(plan.parent && {
          parentStep: { name: plan.parent.step, record: { vmId: handle.vmId } },
        }),
        retryKey: null,
      };

      const queued =
        plan.forced === undefined
          ? await operations.start(sleep.definition, { ...input, params })
          : await operations.start(
              sleep.forcedDefinition,
              {
                ...input,
                principal: plan.forced.principal,
                params: ForcedSleepParamsSchema.parse({ ...params, notice: plan.forced.notice }),
              },
              plan.forced.check,
            );

      try {
        const operation = await runSleep(deps, queued.operationId, plan.forced !== undefined);

        const parked = operations.readParked(queued.operationId);

        if (plan.forced !== undefined && parked !== null) {
          throw new ImpdError('PARKED', {
            message: 'The forced sleep is parked.',
            data: { operationId: queued.operationId, why: parked.why },
          });
        }

        return settleSleep(
          {
            groups: deps.groups,
            sleep,
            wake: deps.wake,
          },
          { operation, handle, group },
        );
      } finally {
        sleep.removeRecords(queued.operationId);
      }
    } finally {
      sleep.forgetLive(plan.impId);
    }
  };
}

async function runSleep(deps: Readonly<SleepDeps>, operationId: string, isForced: boolean) {
  try {
    await deps.runner.run(operationId);

    const operation = await deps.operations.readOperation(operationId);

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
