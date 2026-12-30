import type { Fit } from '@impz/api';
import type { MemoryFit } from '../host-memory/ram-governor';
import type { RamUsage } from '../host-memory/types';
import { isRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import type { CheckFit, FitAsk } from './types';
import { withRefusal } from './with-refusal';

export interface FitReaderDeps {
  readonly budgetMib: number;
  readonly readMemoryUse: () => Promise<RamUsage>;

  // throws what a grant would refuse with
  readonly readMemoryFit: (ask: FitAsk) => Promise<MemoryFit>;
  readonly readDiskStatus: () => Promise<{
    readonly availableBytes: number;
    readonly pendingBytes: number;
    readonly reserveBytes: number;
  }>;
}

type ReadFit = (
  ask: FitAsk,
  checks: readonly CheckFit[],

  // cuts a memory refusal to the imps that the caller may see
  showError: (error: unknown) => unknown,
) => Promise<Fit>;

export function createFitReader(deps: FitReaderDeps): ReadFit {
  return async (ask, checks, showError) => {
    const [memory, use, disk, others] = await Promise.all([
      withRefusal(() => deps.readMemoryFit(ask), showError),
      deps.readMemoryUse(),
      deps.readDiskStatus(),
      Promise.all(checks.map((check) => check(ask))),
    ]);

    // a create asks for memory last
    const reasons = [...others, memory].filter((answer) => isRefused(answer));

    return {
      fits: reasons.length === 0,
      reasons: reasons.map((refused) => toReason(refused)),
      sleepsOthers: memory === 'after-sleep',
      freeMemoryMib:
        deps.budgetMib - use.usedMib - use.reservedMib - use.headroomMib - use.priorityKeptMib,
      freeDiskBytes: Math.max(0, disk.availableBytes - disk.pendingBytes - disk.reserveBytes),
    };
  };
}

function toReason(refused: Refused): Fit['reasons'][number] {
  return {
    code: refused.code,
    message: refused.message,
    ...(refused.data !== undefined && { data: refused.data }),
  };
}
