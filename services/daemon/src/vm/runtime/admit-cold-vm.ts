import { getErrorMessage } from '@impz/shared';
import type { ImpRecord } from '../../platform/db/list-imps';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { HugePages } from '../backends/firecracker/firecracker-client';
import { buildUffdDeviceError } from '../imps-contract/build-uffd-device-error';
import type { MemoryAdmission } from '../imps-contract/memory-admission';
import { isHugePoolError } from '../imps-contract/ram-budget-error';

type ColdImp = Pick<ImpRecord, 'id' | 'name' | 'memoryMib' | 'maxMemoryMib'>;

interface ColdAdmissionDeps {
  readonly config: { readonly bootReservePercent: number };
  readonly admission: Pick<MemoryAdmission, 'admit'>;
  readonly probeUffdDevice: () => boolean;
}

interface ColdAdmissionOptions {
  readonly maySleepImps: boolean;
  readonly signal?: AbortSignal | undefined;
  readonly hugePages: HugePages;
  readonly pickOffPool?: () => HugePages;
  readonly getPoolCharge: (
    imp: ColdImp,
    pages: HugePages,
  ) => Readonly<{ hugePagesMib: number; elasticPoolMib?: number }>;
}

export async function admitColdVm(
  context: ColdAdmissionDeps,
  imp: ColdImp,
  vmId: string,
  options: ColdAdmissionOptions,
): Promise<HugePages> {
  const picked = options.hugePages;

  if (picked === '2M' && !context.probeUffdDevice()) {
    throw buildUffdDeviceError();
  }

  const admit = (hugePages: HugePages) =>
    context.admission.admit({
      vmId,
      id: imp.id,
      name: imp.name,
      maySleepImps: options.maySleepImps,
      ...(options.signal !== undefined && { signal: options.signal }),
      reserveMib: Math.ceil((imp.memoryMib * context.config.bootReservePercent) / 100),
      memoryMib: imp.maxMemoryMib,
      ...options.getPoolCharge(imp, hugePages),
    });

  try {
    await admit(picked);

    return picked;
  } catch (error) {
    if (
      options.pickOffPool === undefined ||
      picked !== '2M' ||
      imp.maxMemoryMib <= imp.memoryMib ||
      !isHugePoolError(error)
    ) {
      throw error;
    }

    const offPool = options.pickOffPool();

    getImpdLogger('imps')
      .with({ imp: imp.name })
      .info('booting off the huge page pool: {reason}', { reason: getErrorMessage(error) });

    await admit(offPool);

    return offPool;
  }
}
