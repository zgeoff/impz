import { VmSurvivedError } from '../../../core/drivers/vm/vm-survived-error';

// the group record names what survived, so a survivor's error carries the ID the record keeps
export function buildGroupNamedFailure(failure: unknown, vmId: string): unknown {
  return failure instanceof VmSurvivedError && failure.vmId === null
    ? new VmSurvivedError(failure.pid, failure.message, vmId)
    : failure;
}
