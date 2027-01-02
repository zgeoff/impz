import type { Refused } from '../tables/refused';
import type { ProtectedImp } from './build-budget-refusal';
import type { Budgets } from './build-budgets';
import {
  buildImpOverBudgetRefusal,
  buildOrdinaryBudgetRefusal,
  buildRamBudgetRefusal,
} from './build-ram-budget-refusal';
import type { UsageTotals } from './build-usage-totals';
import type { AdmissionRequest } from './memory-admission';
import { pickEffectiveShortfall } from './pick-effective-shortfall';
import type { EffectiveShortfall } from './pick-effective-shortfall';
import { pickShortfall } from './pick-shortfall';
import type { Shortfall } from './pick-shortfall';
import type { PriorityRam } from './types';

export interface StartAdmission {
  // what the start misses of the whole budget, on a host that runs nothing else
  readonly limit: Shortfall;
  readonly buildLimitRefusal: (usage: UsageTotals) => Refused;
  readonly findShortfall: (usage: UsageTotals, unlistedMib: number) => EffectiveShortfall;
  readonly buildRoomRefusal: (
    shortfall: Shortfall,
    protectedImps: readonly ProtectedImp[],
    kept: PriorityRam | null,
  ) => Refused;
}

export function buildStartAdmission(
  budgets: Readonly<Budgets>,
  request: Readonly<Pick<AdmissionRequest, 'vmId' | 'memoryMib' | 'reserveMib'>>,
  isPriority: boolean,
): StartAdmission {
  const limit = pickShortfall({ ramMib: 0, ordinaryMib: 0 }, budgets, request.memoryMib);

  return {
    limit,
    buildLimitRefusal: (usage) =>
      buildImpOverBudgetRefusal(limit.budget, {
        budgetMib: limit.budgetMib,
        usedMib: limit.budget === 'ordinary' ? usage.ordinaryEffectiveMib : usage.effectiveMib,
        requestedMib: request.memoryMib,
      }),
    findShortfall: (usage, unlistedMib) =>
      pickEffectiveShortfall(
        usage,
        budgets,
        Math.max(0, request.reserveMib - (usage.byVM.get(request.vmId) ?? 0), unlistedMib),
        isPriority,
      ),
    buildRoomRefusal: (shortfall, protectedImps, kept) => {
      const short = {
        budgetMib: shortfall.budgetMib,
        usedMib: shortfall.usedMib,
        requestedMib: request.reserveMib,
        protected: protectedImps,
        ...(kept !== null && { kept }),
      };

      return shortfall.budget === 'ordinary'
        ? buildOrdinaryBudgetRefusal(short)
        : buildRamBudgetRefusal(short);
    },
  };
}
