import type { HeldRecord } from '../../core/turns/types';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import { readVmIdentity } from '../../vm/sleep/vm-identity';
import { findElasticPoolMib } from './get-pool-charge-mib';
import type { ImpMemory, ImpVms } from './imp-context';

// Keeps an elastic pool guest charged while its VM, which outlived its stop, may still run: at its
// promise, or at its whole charge where impd knows none, as after a restart. False for any other
// guest, whose admission the caller releases.
export function holdSurvivorPool(
  context: Pick<ImpVms, 'findPaths'> & Pick<ImpMemory, 'admission'>,
  imp: Pick<HeldRecord, 'id' | 'memoryMib' | 'maxMemoryMib'>,
  handle: VmHandle | null,
  pages?: Parameters<typeof findElasticPoolMib>[1],
): boolean {
  const hugePages =
    pages === undefined ? readVmIdentity(context.findPaths(imp.id))?.hugePages : pages;

  const wholeMib = findElasticPoolMib(imp, hugePages, undefined);

  return context.admission.holdPool({ id: imp.id, handle, wholeMib: wholeMib ?? null });
}
