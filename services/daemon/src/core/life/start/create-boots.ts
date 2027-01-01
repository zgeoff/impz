import type { Operation, OperationRunner } from '@impz/durable';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { requireLeasePlacement } from '../leases/require-lease-placement';
import { createBootVMs } from '../vms/create-boot-vms';
import type { VMsDependencies } from '../vms/types';
import { buildBootParams } from './build-boot-params';
import { createBootOperation } from './create-boot-operation';
import { createRestoreBoot } from './create-restore-boot';
import { readBootOutcome } from './read-boot-outcome';
import type { BootOperationDeps, Boots } from './types';

interface BootsDependencies
  extends Omit<BootOperationDeps, 'awaitDisk' | 'findVMs'>, VMsDependencies<'boots'> {
  // the runner that is built from `definitions`
  readonly findRunner: () => OperationRunner<ImpTransaction>;
  readonly readOperation: (id: string) => Promise<Operation | null>;
}

export function createBoots(deps: Readonly<BootsDependencies>): Boots {
  const findVMs = createBootVMs(deps);

  // the disks that a live boot's caller is still creating, by imp ID. Nothing is pending after a
  // restart, which a boot cut by one fails anyway.
  const pendingDisks = new Map<string, Promise<unknown>>();

  const boot = createBootOperation({
    ...deps,
    findVMs,
    awaitDisk: (impId) => pendingDisks.get(impId) ?? Promise.resolve(),
  });

  const restoreBoot = createRestoreBoot(boot.definition, (vmID) => deps.findCalls().hasGrant(vmID));

  return {
    definitions: [boot.definition, restoreBoot.definition],
    bootVM: async (plan, lease) => {
      requireLeasePlacement(plan, lease);

      const params = buildBootParams(plan, lease);
      const vms = findVMs();

      // before the boot is stored, so an imp that can have no cgroup leaves no failed operation
      vms.setupCgroup(plan);
      vms.markLive(plan.vmId, plan.replacedVM);

      if (plan.diskReady !== undefined) {
        pendingDisks.set(plan.impId, plan.diskReady);
      }

      try {
        const runner = deps.findRunner();

        const queued = await restoreBoot.start(runner, params, plan.parent);

        try {
          await runner.run(queued.operationId);

          return await readBootOutcome(
            { readOperation: deps.readOperation, boot },
            queued.operationId,
            params,
          );
        } finally {
          boot.removeRecords(queued.operationId);
        }
      } finally {
        pendingDisks.delete(plan.impId);
        vms.forgetLive(plan.vmId);
        vms.forgetCgroup(plan.impId);
      }
    },
  };
}
