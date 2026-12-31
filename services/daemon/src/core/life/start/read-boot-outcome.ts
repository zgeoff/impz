import type { Operation } from '@impz/durable';
import invariant from 'tiny-invariant';
import { buildFirecrackerHandle } from '../../../vm/imps-contract/vm-handle';
import { VmSurvivedError } from '../../../vm/imps-contract/vm-survived-error';
import { BootResultSchema } from '../../../vm/runtime/boot-params';
import type { BootParams } from '../../../vm/runtime/boot-params';
import type { RunningVm } from '../../../vm/runtime/vm-runtime';
import type { BootOperation } from './create-boot-operation';

interface BootOutcomeDeps {
  readonly readOperation: (id: string) => Promise<Operation | null>;
  readonly boot: Pick<BootOperation, 'readTimings' | 'findSurvivor' | 'findFailure'>;
}

// what the finished operation says: the VM, or the error of the step that ended the boot
export async function readBootOutcome(
  deps: Readonly<BootOutcomeDeps>,
  operationId: string,
  params: BootParams,
): Promise<RunningVm> {
  const operation = await deps.readOperation(operationId);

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

  // an undo that failed to stop the VM leaves the operation open: the VM may hold the disk
  if (operation.state === 'running') {
    throw deps.boot.findSurvivor(operationId) ?? new VmSurvivedError(0, message, params.vmId);
  }

  throw deps.boot.findFailure(operationId) ?? new Error(message);
}
