import type { ImpRecord } from '../../../platform/db/list-imps';
import { readVmIdentity } from '../../../vm/sleep/vm-identity';
import type { ImpPaths } from '../../../vm/storage/build-imp-paths';
import type { VmHandle } from '../../drivers/vm/vm-handle';
import type { MemoryAdmission } from '../../host-memory/memory-admission';
import { getPoolChargeMib } from './get-pool-charge-mib';

interface SurvivorHoldDeps {
  readonly findPaths: (impID: string) => ImpPaths;
  readonly admission: Pick<MemoryAdmission, 'observeSurvivor'>;
}

// Keeps the memory of a VM that would not stop. Without its page size, the VM counts as one on huge
// pages when nothing on disk says otherwise.
export function holdSurvivorPool(
  deps: SurvivorHoldDeps,
  imp: ImpRecord,
  handle: VmHandle | null,
  pages?: Parameters<typeof getPoolChargeMib>[1],
): void {
  if (handle === null) {
    return;
  }

  const hugePages =
    pages === undefined ? (readVmIdentity(deps.findPaths(imp.id))?.hugePages ?? '2M') : pages;

  deps.admission.observeSurvivor(imp, handle.vmId, getPoolChargeMib(imp, hugePages));
}
