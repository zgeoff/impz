import type { Operation, OperationRunner } from '@impz/durable';
import type { SlotLease } from '../../../platform/db/slot-lease';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { requireLeasePlacement } from '../../../vm/runtime/require-lease-placement';
import type { RunningVm } from '../../../vm/runtime/vm-runtime';
import { buildBootParams } from './build-boot-params';
import { createBootOperation } from './create-boot-operation';
import type { BootOperation, BootOperationDeps } from './create-boot-operation';
import { createRestoreBoot } from './create-restore-boot';
import { readBootOutcome } from './read-boot-outcome';
import type { BootPlan } from './types';

interface BootsDependencies extends Omit<BootOperationDeps, 'awaitDisk'> {
  // the runner that is built from `definitions`
  readonly findRunner: () => OperationRunner<ImpTransaction>;
  readonly readOperation: (id: string) => Promise<Operation | null>;

  // whether the governor holds a grant for the VM, which it alone knows
  readonly hasGrant: (vmID: string) => boolean;
}

export interface Boots {
  readonly definitions: readonly BootOperation['definition'][];

  // boots a VM on the NIC and the link of the slot's lease, which the boot's steps read again by
  // its ID
  readonly bootVM: (plan: BootPlan, lease: SlotLease) => Promise<RunningVm>;
}

export function createBoots(deps: Readonly<BootsDependencies>): Boots {
  // the disks that a live boot's caller is still creating, by imp ID. Nothing is pending after a
  // restart, which a boot cut by one fails anyway.
  const pendingDisks = new Map<string, Promise<unknown>>();

  const boot = createBootOperation({
    ...deps,
    awaitDisk: (impId) => pendingDisks.get(impId) ?? Promise.resolve(),
  });

  const restoreBoot = createRestoreBoot(boot.definition, deps.hasGrant);

  return {
    definitions: [boot.definition, restoreBoot.definition],
    bootVM: async (plan, lease) => {
      requireLeasePlacement(plan, lease);

      const params = buildBootParams(plan, lease);

      const runQueued = async () => {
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
      };

      if (plan.diskReady !== undefined) {
        pendingDisks.set(plan.impId, plan.diskReady);
      }

      try {
        return await deps.findVMs().runForCaller(plan, runQueued);
      } finally {
        pendingDisks.delete(plan.impId);
      }
    },
  };
}
