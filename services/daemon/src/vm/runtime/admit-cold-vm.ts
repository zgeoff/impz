import { getErrorMessage } from '@impz/shared';
import type { ImpRecord } from '../../platform/db/list-imps';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { HugePages } from '../backends/firecracker/firecracker-client';
import type { MemoryAdmission } from '../imps-contract/memory-admission';
import { runColdVMRequest } from './run-cold-vm-request';
import type { ColdPages, ColdRequestDeps } from './run-cold-vm-request';

type ColdImp = Pick<ImpRecord, 'id' | 'name' | 'memoryMib' | 'maxMemoryMib'>;

interface ColdAdmissionDeps extends Pick<ColdRequestDeps<ColdImp>, 'config' | 'probeUffdDevice'> {
  readonly admission: Pick<MemoryAdmission, 'admit'>;
}

interface ColdAdmissionOptions extends ColdPages, Pick<ColdRequestDeps<ColdImp>, 'getPoolCharge'> {
  readonly maySleepImps: boolean;
  readonly signal?: AbortSignal | undefined;
}

export async function admitColdVm(
  context: ColdAdmissionDeps,
  imp: ColdImp,
  vmId: string,
  options: ColdAdmissionOptions,
): Promise<HugePages> {
  const deps = {
    config: context.config,
    probeUffdDevice: context.probeUffdDevice,
    getPoolCharge: options.getPoolCharge,
  };

  const admitted = await runColdVMRequest(deps, imp, options, (request, poolRefusal) => {
    if (poolRefusal !== null) {
      getImpdLogger('imps')
        .with({ imp: imp.name })
        .info('booting off the huge page pool: {reason}', { reason: getErrorMessage(poolRefusal) });
    }

    return context.admission.admit({
      vmId,
      id: imp.id,
      name: imp.name,
      maySleepImps: options.maySleepImps,
      ...(options.signal !== undefined && { signal: options.signal }),
      ...request,
    });
  });

  return admitted.hugePages;
}
