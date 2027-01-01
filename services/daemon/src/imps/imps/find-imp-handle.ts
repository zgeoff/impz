import { buildFirecrackerHandle } from '../../core/drivers/vm/vm-handle';
import type { VmHandle } from '../../core/drivers/vm/vm-handle';
import type { ImpRecord } from '../../platform/db/list-imps';

// null: the imp has no VM, or a VM that impd has not given an ID yet
export function findImpHandle(imp: Pick<ImpRecord, 'vmId'>): VmHandle | null {
  return imp.vmId === null ? null : buildFirecrackerHandle(imp.vmId);
}
