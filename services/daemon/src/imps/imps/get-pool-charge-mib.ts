import { getRegionMib } from '../../vm/runtime';
import type { HugePages } from '../../vm/runtime';

interface ChargedImp {
  readonly memoryMib: number;
  readonly maxMemoryMib: number;
}

// The pool memory that a VM on these pages may take until it exits: its base and its whole hot-plug
// region, which Firecracker sizes in whole slots. Firecracker maps both with MAP_NORESERVE, so a
// page that nothing was charged for kills the guest that touches it on an empty pool.
export function getPoolChargeMib(
  imp: Readonly<ChargedImp>,
  hugePages: HugePages | null | undefined,
): number {
  return hugePages === '2M' ? imp.memoryMib + getRegionMib(imp.memoryMib, imp.maxMemoryMib) : 0;
}
