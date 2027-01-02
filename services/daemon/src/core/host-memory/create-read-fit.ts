import type { HostResources } from '../../vm/host/host-resources';
import { RefusalError } from '../errors/refusal-error';
import type { StartAdmission } from './build-start-admission';
import type { UsageTotals } from './build-usage-totals';
import type { PoolClaims } from './create-pool-claims';
import type { AdmissionRequest } from './memory-admission';
import { pickMemoryFit } from './pick-memory-fit';
import type { HostUsageInput } from './pick-memory-fit';
import type { MemoryDeps } from './ram-governor';
import type { AwakeImp, FitRequest, MemoryFit, PriorityRam } from './types';

interface ReadFitDeps extends Pick<MemoryDeps, 'now' | 'isBusy' | 'host'> {
  readonly claims: Pick<PoolClaims<AwakeImp>, 'checkHugePool'>;
  readonly isPriorityImp: (imp: AwakeImp) => boolean;
  readonly prepareStart: (
    request: AdmissionRequest,
  ) => StartAdmission & { readonly hugePagesMib: number; readonly isPriority: boolean };
  readonly buildKept: (mib: number) => PriorityRam | null;
  readonly readKept: (excludeID: string) => Promise<PriorityRam | null>;
  readonly readUsageInput: (
    excludeID: null,
    readVm: HostResources['readVmRam'],
  ) => Promise<HostUsageInput>;
  readonly readEffectiveUsage: (
    excludeID: null,
    readVm?: HostResources['readVmRam'],
  ) => Promise<UsageTotals>;
}

// stands for the VM of an imp that doesn't exist, which no charge or reading is under
const FIT_ID = 'fit';

// Runs outside the queue of admissions, so an answer never waits for an imp that falls asleep.
export function createReadFit(deps: ReadFitDeps): (asked: FitRequest) => Promise<MemoryFit> {
  return async (asked) => {
    const request = { ...asked, vmId: FIT_ID, id: FIT_ID, name: null };
    const start = deps.prepareStart(request);

    if (start.limit.missingMib > 0) {
      const usage = await deps.readEffectiveUsage(null);

      throw new RefusalError(start.buildLimitRefusal(usage));
    }

    if (start.hugePagesMib > 0) {
      await deps.claims.checkHugePool(request, start.hugePagesMib, () =>
        start.isPriority ? Promise.resolve(null) : deps.readKept(FIT_ID),
      );
    }

    // a grant takes the cheap reading when that one leaves room
    const bound = await deps.readEffectiveUsage(null, deps.host.readResidentRam);

    if (start.findShortfall(bound, 0).missingMib <= 0) {
      return 'now';
    }

    const input = await deps.readUsageInput(null, deps.host.readVmRam);

    const picked = pickMemoryFit(input, start, {
      nowMs: deps.now(),
      sparesPriority: !start.isPriority,
      isPriorityImp: deps.isPriorityImp,
      isBusy: deps.isBusy,
    });

    if (picked.kind === 'short') {
      const kept = deps.buildKept(picked.shortfall.keptMib);

      throw new RefusalError(start.buildRoomRefusal(picked.shortfall, picked.protected, kept));
    }

    return picked.kind;
  };
}
