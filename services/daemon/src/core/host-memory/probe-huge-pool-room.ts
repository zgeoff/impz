import type { GrowRequest } from '../../vm/memory/types';
import type { PriorityRam } from '../../vm/vm-config';
import type { makeCheckHugePool } from './make-check-huge-pool';
import { isHugePoolError } from './ram-budget-error';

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
    if (!isHugePoolError(error)) {
      throw error;
    }

    return false;
  }
}
