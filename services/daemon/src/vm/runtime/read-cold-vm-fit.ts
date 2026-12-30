import type { AdmissionRequest } from '../imps-contract/memory-admission';
import { getColdPoolCharge } from './get-pool-charge-mib';
import { pickColdPages, readPageSettings } from './pick-huge-pages';
import { runColdVMRequest } from './run-cold-vm-request';
import type { ColdRequestDeps } from './run-cold-vm-request';

export interface FittedImp {
  readonly name: string | null;
  readonly memoryMib: number;
  readonly maxMemoryMib: number;
}

interface ColdFitDeps<Fit> extends Pick<ColdRequestDeps<FittedImp>, 'probeUffdDevice'> {
  readonly config: ColdRequestDeps<FittedImp>['config'] &
    Parameters<typeof readPageSettings>[0]['config'];
  readonly probeTransparentHugePages: () => boolean;
  readonly readFit: (
    request: Pick<
      AdmissionRequest,
      'priorityName' | 'reserveMib' | 'memoryMib' | 'hugePagesMib' | 'elasticPoolMib'
    >,
  ) => Promise<Fit>;
}

// Whether the memory of an imp that doesn't exist yet would be granted, asked for as its first cold
// start would ask.
export async function readColdVMFit<Fit>(deps: ColdFitDeps<Fit>, imp: FittedImp): Promise<Fit> {
  const answered = await runColdVMRequest(
    { ...deps, getPoolCharge: getColdPoolCharge },
    imp,
    pickColdPages(readPageSettings(deps), imp),
    (request) => deps.readFit({ ...request, ...(imp.name !== null && { priorityName: imp.name }) }),
  );

  return answered.result;
}
