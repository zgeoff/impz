import type { GrowRequest } from './elastic/types';
import { findRefusedBudget } from './find-refused-budget';
import type { makeCheckHugePool } from './make-check-huge-pool';
import type { PriorityRam } from './types';

// Whether the pool still holds what a running guest was charged and has not touched. The charge
// covers its growth, so this refuses only where something impd did not charge took pages.
export async function probeHugePoolRoom(
  checkHugePool: ReturnType<typeof makeCheckHugePool>,
  request: Readonly<GrowRequest>,
  chargeMib: number,
  readKept: () => Promise<PriorityRam | null>,
): Promise<boolean> {
  try {
    await checkHugePool(
      {
        vmId: request.vmId,
        id: request.id,
        name: request.name,
        reserveMib: request.mib,
        memoryMib: 0,
      },
      chargeMib,
      readKept,
    );

    return true;
  } catch (error) {
    if (findRefusedBudget(error) !== 'pool') {
      throw error;
    }

    return false;
  }
}
