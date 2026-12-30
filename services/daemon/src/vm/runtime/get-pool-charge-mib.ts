import type { HugePages } from '../backends/firecracker/firecracker-client';
import { getRegionMib } from '../backends/firecracker/resolve-max-memory-mib';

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

// What an elastic VM on these pages holds of the pool with this much plugged, or its whole charge
// where the plugged size is unknown; undefined for any other VM.
export function findElasticPoolMib(
  imp: Readonly<ChargedImp>,
  hugePages: HugePages | null | undefined,
  pluggedMib: number | undefined,
): number | undefined {
  const wholeMib = getPoolChargeMib(imp, hugePages);

  if (wholeMib === 0 || imp.maxMemoryMib <= imp.memoryMib) {
    return undefined;
  }

  return pluggedMib === undefined ? wholeMib : Math.min(wholeMib, imp.memoryMib + pluggedMib);
}

export function getColdPoolCharge(imp: Readonly<ChargedImp>, pages: HugePages) {
  const elasticPoolMib = findElasticPoolMib(imp, pages, 0);

  return {
    hugePagesMib: getPoolChargeMib(imp, pages),
    ...(elasticPoolMib !== undefined && { elasticPoolMib }),
  };
}
