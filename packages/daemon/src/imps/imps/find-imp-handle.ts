import type { ImpRecord } from '../../platform/db/list-imps';
import { buildFirecrackerHandle } from '../../vm/imps-contract/vm-handle';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';

// null: the imp has no VM, or a VM that impd has not given an ID yet
export function findImpHandle(imp: Pick<ImpRecord, 'vmId'>): VmHandle | null {
  return imp.vmId === null ? null : buildFirecrackerHandle(imp.vmId);
}
