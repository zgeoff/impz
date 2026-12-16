import invariant from 'tiny-invariant';
import { buildFirecrackerHandle } from '../imps-contract/vm-handle';
import { VmSurvivedError } from '../imps-contract/vm-survived-error';
import { BootResultSchema } from './boot-params';
import type { BootParams } from './boot-params';
import type { BootOperation } from './create-boot-operation';
import type { Group } from './create-group-finder';
import type { VmOperations } from './vm-operations';
import type { RunningVm } from './vm-runtime';

interface BootOutcomeDeps {
  readonly operations: Pick<VmOperations, 'readOperation'>;
  readonly boot: Pick<BootOperation, 'readTimings' | 'findSurvivor' | 'findFailure'>;
  readonly findGroup: (handle: ReturnType<typeof buildFirecrackerHandle>) => Group | null;
}

// what the finished operation says: the VM, or the error of the step that ended the boot
export async function readBootOutcome(
  deps: Readonly<BootOutcomeDeps>,
  operationId: string,
  params: BootParams,
): Promise<RunningVm> {
  const operation = await deps.operations.readOperation(operationId);

  invariant(operation !== null, `the boot operation ${operationId} has no row`);

  if (operation.state === 'succeeded') {
    const guest = BootResultSchema.parse(operation.result);

    return {
      handle: buildFirecrackerHandle(params.vmId),
      hugePages: params.hugePages ?? 'None',
      firecrackerVersion: guest.firecrackerVersion,
      agentVersion: guest.agentVersion,
      timings: deps.boot.readTimings(operationId),
      guestSteps: guest.guestSteps ?? undefined,
      identityReset: guest.identityReset ?? undefined,
      bootId: guest.bootId ?? undefined,
    };
  }

  const message = operation.error?.message ?? `the boot ended ${operation.state}`;

  // an undo that failed to stop the VM leaves the operation open: the group may hold the disk
  if (operation.state === 'running') {
    const survivor = deps.boot.findSurvivor(operationId);
    const pid = deps.findGroup(buildFirecrackerHandle(params.vmId))?.pid ?? 0;

    throw survivor ?? new VmSurvivedError(pid, message, params.vmId);
  }

  throw deps.boot.findFailure(operationId) ?? new Error(message);
}
