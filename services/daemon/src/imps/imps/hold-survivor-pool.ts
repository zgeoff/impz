import { getPoolChargeMib } from '../../core/life/start/get-pool-charge-mib';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import { readVmIdentity } from '../../vm/sleep/vm-identity';
import type { ImpMemory, ImpVms } from './imp-context';

export function holdSurvivorPool(
  context: Pick<ImpVms, 'findPaths'> & Pick<ImpMemory, 'admission'>,
  imp: ImpRecord,
  handle: VmHandle | null,
  pages?: Parameters<typeof getPoolChargeMib>[1],
): void {
  if (handle === null) {
    return;
  }

  const hugePages =
    pages === undefined ? (readVmIdentity(context.findPaths(imp.id))?.hugePages ?? '2M') : pages;

  context.admission.observeSurvivor(imp, handle.vmId, getPoolChargeMib(imp, hugePages));
}
