import { resolve } from 'node:path';
import type { OperationRunner } from '@impz/durable';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { CpuCgroups } from '../backends/firecracker/cpu-cgroups';
import type { VmHandle } from '../imps-contract/vm-handle';
import type { ImpVmPaths } from '../storage/vm-paths';
import type { createForkOperation } from './create-fork-operation';
import type { Group } from './create-group-finder';
import { ForkParamsSchema } from './fork-params';
import { settleFork } from './settle-fork';
import type { VmOperations } from './vm-operations';
import type { VmRuntime } from './vm-runtime';

interface ForkDeps {
  readonly fork: ReturnType<typeof createForkOperation>;
  readonly operations: OperationRunner<ImpTransaction>;
  readonly readOperation: Pick<VmOperations, 'readOperation'>;
  readonly cgroups: Pick<CpuCgroups, 'setup'>;
  readonly requireGroup: (handle: VmHandle) => Group;
  readonly findVmPaths: (impId: string) => ImpVmPaths;

  // the snapshot's vsock reset ends the guest's side of every connection, and the host's side
  // would stay open for ever
  readonly closeAgentStreams: (vmId: string) => void;
}

// Queues the fork's operation and runs it to its end, holding the source's admission and cgroup
// for its undo.
export function makeForkVm(deps: Readonly<ForkDeps>): NonNullable<VmRuntime['forks']>['forkVm'] {
  return async (handle, plan) => {
    const group = deps.requireGroup(handle);

    if (group.pid === null) {
      throw new Error(`VM ${handle.vmId} has no firecracker process`);
    }

    const params = ForkParamsSchema.parse({
      vmId: handle.vmId,
      impId: plan.impId,
      slot: plan.slot,
      cpu: plan.cpu,
      memoryMib: plan.memoryMib,
      jailUid: plan.jailUid,
      forkId: plan.forkId,
      forkJailUid: plan.forkJailUid,
      base: plan.base ?? null,
      pluggedMib: plan.pluggedMib ?? null,

      // minted once, so a claim that a restart repeats gives the same machine ID
      machineId: crypto.randomUUID().replaceAll('-', ''),
      sourceDiskPath: resolve(deps.findVmPaths(plan.impId).disk),
      trigger: plan.trigger,
      meta: plan.meta,
    });

    deps.fork.markLive(plan.impId, deps.cgroups.setup(plan.impId, plan.cpu, plan.memoryMib));

    try {
      const queued = await deps.operations.start(deps.fork.definition, {
        params,
        principal: 'impd',
        targetId: plan.forkId,
        parentId: null,
        retryKey: null,
      });

      try {
        await deps.operations.run(queued.operationId);

        return await settleFork(
          { operations: deps.readOperation, fork: deps.fork },
          queued.operationId,
        );
      } finally {
        // a snapshot that began reset the vsock whether or not the fork went on, and the source
        // resumes after a failed fork too
        const isSnapshotBegun = await probeSnapshotBegun(deps.readOperation, queued.operationId);

        if (isSnapshotBegun) {
          deps.closeAgentStreams(handle.vmId);
        }

        deps.fork.removeRecords(queued.operationId);
      }
    } finally {
      deps.fork.forgetLive(plan.impId);
    }
  };
}

async function probeSnapshotBegun(
  operations: Pick<VmOperations, 'readOperation'>,
  operationId: string,
): Promise<boolean> {
  const operation = await operations.readOperation(operationId);

  return (
    operation?.steps.some((step) => step.name === 'writeMemory' && step.state !== 'queued') === true
  );
}
