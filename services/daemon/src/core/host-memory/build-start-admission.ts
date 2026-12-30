import type { AdmissionRequest } from '../../vm/imps-contract/memory-admission';
import {
  buildImpOverBudgetError,
  buildOrdinaryBudgetError,
  buildRamBudgetError,
} from '../../vm/imps-contract/ram-budget-error';
import type { ProtectedImp, RamBudgetError } from '../../vm/imps-contract/ram-budget-error';
import type { PriorityRam } from '../../vm/vm-config';
import type { Budgets } from './build-budgets';
import type { UsageTotals } from './build-usage-totals';
import { pickEffectiveShortfall } from './pick-effective-shortfall';
import type { EffectiveShortfall } from './pick-effective-shortfall';
import { pickShortfall } from './pick-shortfall';
import type { Shortfall } from './pick-shortfall';

export interface StartAdmission {
  // what the start misses of the whole budget, on a host that runs nothing else
  readonly limit: Shortfall;
  readonly buildLimitError: (usage: UsageTotals) => RamBudgetError;
  readonly findShortfall: (usage: UsageTotals, unlistedMib: number) => EffectiveShortfall;
  readonly buildRoomError: (
    shortfall: Shortfall,
    protectedImps: readonly ProtectedImp[],
    kept: PriorityRam | null,
  ) => RamBudgetError;
}

export function buildStartAdmission(
  budgets: Readonly<Budgets>,
  request: Readonly<Pick<AdmissionRequest, 'vmId' | 'memoryMib' | 'reserveMib'>>,
  isPriority: boolean,
): StartAdmission {
  const limit = pickShortfall({ ramMib: 0, ordinaryMib: 0 }, budgets, request.memoryMib);

  return {
    limit,
    buildLimitError: (usage) =>
      buildImpOverBudgetError(limit.budget, {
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
    buildRoomError: (shortfall, protectedImps, kept) => {
      const refusal = {
        budgetMib: shortfall.budgetMib,
        usedMib: shortfall.usedMib,
        requestedMib: request.reserveMib,
        protected: protectedImps,
        ...(kept !== null && { kept }),
      };

      return shortfall.budget === 'ordinary'
        ? buildOrdinaryBudgetError(refusal)
        : buildRamBudgetError(refusal);
    },
  };
}
