import { buildFirecrackerHandle } from './vm-handle';
import type { VmHandle } from './vm-handle';

interface VMOwner {
  readonly vmId: string | null;
}

// null: the imp has no VM, or a VM that impd has not given an ID yet
export function findImpHandle(imp: VMOwner): VmHandle | null {
  return imp.vmId === null ? null : buildFirecrackerHandle(imp.vmId);
}
