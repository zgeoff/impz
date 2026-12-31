import { buildUffdDeviceError } from '../../../vm/imps-contract/build-uffd-device-error';
import type { AdmissionRequest } from '../../../vm/imps-contract/memory-admission';
import { isHugePoolError } from '../../../vm/imps-contract/ram-budget-error';
import type { HugePages } from '../../drivers/vm/types';
import type { ColdMemory, ColdPages, ColdRequestDeps } from './types';

type ColdVMRequest = Pick<
  AdmissionRequest,
  'reserveMib' | 'memoryMib' | 'hugePagesMib' | 'elasticPoolMib'
>;

// Asks for the memory of a cold start, and asks again off the huge page pool for an elastic imp
// that the pool has no room for; the second call gets the refusal of the first.
export async function runColdVMRequest<Imp extends ColdMemory, Result>(
  deps: ColdRequestDeps<Imp>,
  imp: Imp,
  pages: ColdPages,
  run: (request: ColdVMRequest, poolRefusal: unknown) => Promise<Result>,
): Promise<{ readonly hugePages: HugePages; readonly result: Result }> {
  const picked = pages.hugePages;

  if (picked === '2M' && !deps.probeUffdDevice()) {
    throw buildUffdDeviceError();
  }

  const runOn = async (hugePages: HugePages, poolRefusal: unknown) => {
    const request = {
      reserveMib: Math.ceil((imp.memoryMib * deps.config.bootReservePercent) / 100),
      memoryMib: imp.maxMemoryMib,
      ...deps.getPoolCharge(imp, hugePages),
    };

    return { hugePages, result: await run(request, poolRefusal) };
  };

  try {
    return await runOn(picked, null);
  } catch (error) {
    if (
      pages.pickOffPool === undefined ||
      picked !== '2M' ||
      imp.maxMemoryMib <= imp.memoryMib ||
      !isHugePoolError(error)
    ) {
      throw error;
    }

    return runOn(pages.pickOffPool(), error);
  }
}
