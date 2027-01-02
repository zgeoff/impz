import { BLOCK_MIB } from '../../drivers/vm/get-region-mib';
import { buildRefused } from '../../tables/refused';
import type { Refused } from '../../tables/refused';

// Movable memory cannot hold the kernel's own allocations, so a guest that is mostly hot-plugged
// memory runs out of kernel memory first.
export const MAX_GROWTH_FACTOR = 4;
export const GROW_STEP_MIB = 256;

// The balloon statistics lag up to 1 s and a tick is 500 ms, so this margin covers a burst of about
// 100 MiB/s.
const LOW_FLOOR_MIB = 128;
const LOW_FRACTION = 0.15;

// The guest kernel pays 64 bytes of base memory per 4 KiB page of plugged memory. Measured, 3 GiB
// plugged cost 48 MiB, and an unplugged region nothing.
const STRUCT_PAGE_MIB_PER_GIB = 16;

export function getLowMib(totalMib: number): number {
  return Math.max(LOW_FLOOR_MIB, totalMib * LOW_FRACTION);
}

export function getSpareTotalMib(usedMib: number): number {
  return Math.max(
    usedMib + LOW_FLOOR_MIB + GROW_STEP_MIB,
    Math.ceil((usedMib + GROW_STEP_MIB) / (1 - LOW_FRACTION)),
  );
}

export function getStructPageMib(mib: number): number {
  return Math.ceil((mib * STRUCT_PAGE_MIB_PER_GIB) / 1024);
}

export function resolveMaxMemoryMib(
  memoryMib: number,
  requested: number | undefined,
): number | Refused {
  if (requested === undefined) {
    return memoryMib;
  }

  if (requested < memoryMib) {
    return buildRefused(
      'BAD_REQUEST',
      `the max memory (${String(requested)} MiB) is less than the memory (${String(memoryMib)} MiB)`,
    );
  }

  const ceiling = memoryMib * MAX_GROWTH_FACTOR;

  if (requested > ceiling) {
    return buildRefused(
      'BAD_REQUEST',
      `the max memory (${String(requested)} MiB) is more than ${String(MAX_GROWTH_FACTOR)} × the memory (${String(ceiling)} MiB): memory the guest grows into cannot hold its kernel's own allocations, so raise the memory too`,
    );
  }

  if (requested > memoryMib && (memoryMib % BLOCK_MIB !== 0 || requested % BLOCK_MIB !== 0)) {
    return buildRefused(
      'BAD_REQUEST',
      `an imp that grows needs a memory (${String(memoryMib)} MiB) and a max memory (${String(requested)} MiB) of whole ${String(BLOCK_MIB)} MiB blocks`,
    );
  }

  return requested;
}

export function toWholeBlocks(mib: number): number {
  return Math.ceil(mib / BLOCK_MIB) * BLOCK_MIB;
}
